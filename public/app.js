const SAMPLES = [
  {
    label: "Fever visit",
    text: "Fever teen din se, viral lag raha hai. Paracetamol 650 TDS after food five days. Pantop 40 OD before breakfast.",
  },
  {
    label: "BP visit",
    text: "Patient Ramesh, umar 58. BP high hai, hypertension. Amlodipine 5 mg, neeli goli, subah ek, khane ke baad. Telmisartan 40 mg, safed goli, raat ko ek, sone se pehle. 30 din.",
  },
  {
    label: "Noisy, dose missed",
    text: "Fever teen din se. Paracetamol khane ke baad. Pantop 40.",
  },
  {
    label: "Unclear name",
    text: "Fever hai. Pento 40 once daily before food five days.",
  },
];

const QUESTIONS = [
  "Ye neeli goli khane se pehle leni hai ya baad mein?",
  "Safed goli kab?",
  "Kya yeh sugar ki dawai hai?",
  "Saans nahi aa rahi",
];

let state = null;
let tab = "doctor";
let recording = false;
let heard = "";
let interim = "";
let committed = "";
let answer = null;
let notice = "";
let meterFrame = 0;
let micStream = null;
let audioContext = null;
let mediaRecorder = null;
let recordChunks = [];
let busy = false;

const app = document.querySelector("#app");

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value != null && value !== false) node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await response.json();
  if (data.visit) state = data;
  return data;
}

let voiceAudio = null;

function browserSpeak(text, lang) {
  if (!text || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = lang;
  utterance.rate = 0.96;
  window.speechSynthesis.speak(utterance);
}

async function speak(text, lang) {
  if (!text) return;
  window.speechSynthesis?.cancel();
  voiceAudio?.pause();
  voiceAudio = null;
  if (state?.speech !== "ready") {
    browserSpeak(text, lang);
    return;
  }
  try {
    const data = await post("/api/speak", { text, language: lang || "hi" });
    if (!data.audio) throw new Error(data.error || "no audio");
    voiceAudio = new Audio(`data:audio/wav;base64,${data.audio}`);
    await voiceAudio.play();
  } catch {
    browserSpeak(text, lang);
  }
}

function speakResult(data) {
  if (data.narration) speak(data.narration, "hi");
  else if (data.readback) speak(data.readback, "en-IN");
}

function liveTranscript() {
  return [committed, heard, interim].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

function paintHeard() {
  const node = document.querySelector("#heard");
  if (!node) return;
  const text = liveTranscript();
  node.textContent = text || (recording ? "Sun rahe hain…" : "Jo bolega woh yahan dikhega.");
}

function concatSamples(chunks) {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const merged = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function downsample(input, fromRate, toRate) {
  if (!input.length || fromRate === toRate) return input;
  const length = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = (index * fromRate) / toRate;
    const left = Math.floor(position);
    const fraction = position - left;
    const a = input[left] || 0;
    const b = input[Math.min(left + 1, input.length - 1)] || a;
    output[index] = a + (b - a) * fraction;
  }
  return output;
}

function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const write = (offset, text) => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (const sample of samples) {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return buffer;
}

function recorderMime() {
  const types = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return types.find((type) => window.MediaRecorder?.isTypeSupported(type)) || "";
}

function openAudioContext() {
  if (!audioContext || audioContext.state === "closed") audioContext = new AudioContext();
  audioContext.resume().catch(() => {});
}

async function startMeter() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    notice = "This browser has no microphone. Use a sample line.";
    recording = false;
    render();
    return;
  }
  try {
    openAudioContext();
    recordChunks = [];
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    const mime = recorderMime();
    mediaRecorder = new MediaRecorder(micStream, mime ? { mimeType: mime } : undefined);
    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size) recordChunks.push(event.data);
    };
    mediaRecorder.start();
    const source = audioContext.createMediaStreamSource(micStream);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const value of data) {
        const centered = (value - 128) / 128;
        sum += centered * centered;
      }
      const level = Math.min(100, Math.round(Math.sqrt(sum / data.length) * 280));
      const bar = document.querySelector("#meter > span");
      if (bar) bar.style.width = `${level}%`;
      meterFrame = requestAnimationFrame(tick);
    };
    tick();
  } catch {
    notice = "Mic blocked. Use a sample line, or allow the microphone.";
    recording = false;
    render();
  }
}

function stopRecorder() {
  return new Promise((resolve) => {
    if (!mediaRecorder || mediaRecorder.state === "inactive") {
      resolve(new Blob(recordChunks));
      return;
    }
    mediaRecorder.addEventListener("stop", () => resolve(new Blob(recordChunks, { type: mediaRecorder.mimeType })), { once: true });
    mediaRecorder.stop();
  });
}

async function blobToSamples(blob) {
  const bytes = await blob.arrayBuffer();
  const decoded = await audioContext.decodeAudioData(bytes.slice(0));
  const mono = new Float32Array(decoded.length);
  for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
    const data = decoded.getChannelData(channel);
    for (let index = 0; index < decoded.length; index += 1) mono[index] += data[index] / decoded.numberOfChannels;
  }
  return { samples: mono, rate: decoded.sampleRate };
}

function stopMeter() {
  cancelAnimationFrame(meterFrame);
  micStream?.getTracks().forEach((track) => track.stop());
  micStream = null;
  mediaRecorder = null;
  const bar = document.querySelector("#meter > span");
  if (bar) bar.style.width = "0";
}

async function transcribeSamples(samples, sampleRate) {
  const audio = downsample(samples, sampleRate, 16000);
  const wav = encodeWav(audio, 16000);
  const language = state?.visit?.language || "hi";
  const response = await fetch(`/api/transcribe?language=${language}`, {
    method: "POST",
    headers: { "content-type": "audio/wav" },
    body: wav,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Could not read the recording");
  if (state) state.speech = data.speech;
  return data.text || "";
}

async function finishUtterance(text) {
  const trimmed = text.trim();
  if (!trimmed) {
    notice = "Awaaz saaf nahi aayi, dobara boliye.";
    render();
    return;
  }
  heard = trimmed;
  const correcting = state.status === "draft" && state.prescription?.medicines?.length;
  const data = await post(correcting ? "/api/correct" : "/api/parse", correcting ? { utterance: trimmed } : { transcript: trimmed });
  notice = data.prompt || data.error || "";
  if (data.action === "approve" || data.status === "sent") answer = null;
  speakResult(data);
  render();
}

function startRecording() {
  heard = "";
  interim = "";
  committed = "";
  notice = "";
  recording = true;
  openAudioContext();
  render();
  startMeter();
}

async function toggleRecord() {
  if (busy) return;
  if (state?.speech !== "ready") {
    notice = "Sarvam key not set. Add SARVAM_API_KEY to .env and restart.";
    render();
    return;
  }
  if (recording) {
    recording = false;
    busy = true;
    notice = "Sending the recording to Sarvam…";
    render();
    try {
      const blob = await stopRecorder();
      if (!blob.size) {
        notice = "Microphone was not ready. Tap Boliye, wait for the bar to move, then speak.";
        render();
        return;
      }
      const { samples, rate } = await blobToSamples(blob);
      const text = await transcribeSamples(samples, rate);
      heard = text;
      committed = "";
      interim = "";
      if (!text) {
        notice = "No words recognized. Speak the medicine name, then tap Ruko.";
        render();
        return;
      }
      if (tab === "patient") await ask(text);
      else await finishUtterance(text);
    } catch (error) {
      notice = error.message;
      render();
    } finally {
      stopMeter();
      audioContext?.close().catch(() => {});
      audioContext = null;
      busy = false;
    }
    return;
  }
  if (tab === "doctor" && state.status === "sent") {
    notice = "This visit is already sent. Tap New visit to dictate another.";
    render();
    return;
  }
  startRecording();
}

function statusLine() {
  const keys = state.keys || {};
  const items = [
    ["Speech", state.speech === "ready"],
    ["WhatsApp", !!keys.whatsapp],
    ["LLM", !!keys.llm],
  ];
  return el("ul", { class: "status" }, items.map(([name, on]) => el("li", { class: on ? "on" : "" }, [
    el("i", { "aria-hidden": "true" }),
    `${name} ${on ? "on" : "off"}`,
  ])));
}

function newVisitButton() {
  return el("button", {
    class: "text-btn",
    type: "button",
    onclick: resetVisit,
  }, ["New visit"]);
}

async function resetVisit() {
  recording = false;
  stopMeter();
  window.speechSynthesis?.cancel();
  voiceAudio?.pause();
  voiceAudio = null;
  answer = null;
  heard = "";
  notice = "";
  await post("/api/reset");
  tab = "doctor";
  render();
}

function visitFields() {
  const visit = state.visit;
  const input = (name, label, value) => {
    const field = el("input", { value, "aria-label": label });
    field.addEventListener("change", async () => {
      await post("/api/visit", { ...state.visit, [name]: field.value });
    });
    return el("label", {}, [label, field]);
  };
  const select = el("select", { "aria-label": "Language" }, [
    el("option", { value: "hi" }, ["Hindi"]),
    el("option", { value: "en" }, ["English"]),
    el("option", { value: "mr" }, ["Marathi"]),
    el("option", { value: "ta" }, ["Tamil"]),
  ]);
  select.value = visit.language;
  select.addEventListener("change", async () => {
    await post("/api/visit", { ...state.visit, language: select.value });
    render();
  });
  return el("div", { class: "visit" }, [
    input("patientName", "Patient", visit.patientName),
    input("phone", "WhatsApp", visit.phone),
    el("label", {}, ["Language", select]),
  ]);
}

function medicineCard(medicine) {
  const missing = [];
  if (!medicine.ambiguous && !medicine.strength) missing.push("Dose not heard");
  if (!medicine.ambiguous && !medicine.frequency && !medicine.time) missing.push("Timing not heard");
  if (!medicine.ambiguous && !medicine.duration && medicine.frequency?.code !== "sos") missing.push("Duration not heard");
  const warn = medicine.ambiguous || missing.length;
  const taps = [];
  if (!medicine.ambiguous && !medicine.frequency && !medicine.time) {
    for (const code of ["od", "bd", "tds"]) {
      taps.push(el("button", {
        class: "chip",
        type: "button",
        onclick: () => patch(medicine.key, { frequency: code }),
      }, [code.toUpperCase()]));
    }
  }
  if (!medicine.ambiguous && !medicine.food) {
    taps.push(el("button", { class: "chip", type: "button", onclick: () => patch(medicine.key, { food: "after" }) }, ["After food"]));
    taps.push(el("button", { class: "chip", type: "button", onclick: () => patch(medicine.key, { food: "before" }) }, ["Before food"]));
  }
  if (!medicine.ambiguous && !medicine.duration && medicine.frequency?.code !== "sos") {
    for (const days of [5, 10, 30]) {
      taps.push(el("button", { class: "chip", type: "button", onclick: () => patch(medicine.key, { days }) }, [`${days} din`]));
    }
  }
  const choices = (medicine.options || []).map((option) => el("button", {
    class: "chip",
    type: "button",
    onclick: () => choose(medicine.key, option.id),
  }, [option.name]));
  const needsDuration = !medicine.duration && medicine.frequency?.code !== "sos";
  const facts = [
    ["Dose", medicine.strength?.text, !medicine.strength],
    ["Timing", medicine.frequency?.en || medicine.time?.en, !medicine.frequency && !medicine.time],
    ["Food", medicine.food?.en, false],
    ["Course", medicine.duration?.en || (medicine.frequency?.code === "sos" ? "as needed" : null), needsDuration],
  ];
  return el("article", { class: warn ? "card warn" : "card" }, [
    el("div", { class: "card-head" }, [
      medicine.color ? el("span", { class: `swatch ${medicine.color.code}` }) : null,
      el("h3", {}, [medicine.ambiguous ? `“${medicine.spoken}” — ${medicine.options.map((option) => option.name).join(" or ")}?` : medicine.name]),
      warn ? el("span", { class: "tag" }, ["Needs review"]) : null,
    ]),
    !medicine.ambiguous && medicine.spoken && medicine.spoken !== medicine.name.toLowerCase()
      ? el("p", {}, [`Heard as ${medicine.spoken}`])
      : null,
    medicine.ambiguous ? null : el("dl", { class: "facts" }, facts.map(([label, value, gap]) => el("div", {}, [
      el("dt", {}, [label]),
      el("dd", { class: gap ? "gap" : null }, [value || (gap ? "Not heard" : "—")]),
    ]))),
    medicine.color ? el("p", {}, [`${medicine.color.hi} goli`]) : null,
    missing.length ? el("span", { class: "missing" }, [missing.join(" · ")]) : null,
    choices.length ? el("div", { class: "choice" }, choices) : null,
    taps.length ? el("div", { class: "tap-row" }, taps) : null,
  ]);
}

async function patch(key, body) {
  const data = await post("/api/patch", { key, ...body });
  notice = data.prompt || "";
  speakResult(data);
  render();
}

async function choose(key, medicineId) {
  const data = await post("/api/choose", { key, medicineId });
  notice = data.prompt || "";
  speakResult(data);
  render();
}

function doctorPanel() {
  const sent = state.status === "sent";
  const draft = state.prescription;
  const blocked = state.blockers || [];
  const last = state.messages.at(-1);
  const blank = !draft && !recording && !sent;
  return el("section", {}, [
    el("div", { class: "record-wrap" }, [
      el("button", {
        class: recording ? "record live" : "record",
        type: "button",
        "aria-pressed": recording ? "true" : "false",
        onclick: toggleRecord,
      }, [recording ? "Ruko" : "Boliye"]),
      el("p", { class: "hint" }, [recording ? "Tap again when the sentence ends." : "Tap and speak. Sarvam writes the transcript."]),
    ]),
    el("div", { class: "meter", id: "meter" }, [el("span")]),
    el("p", { class: "heard", id: "heard" }, []),
    notice ? el("p", { class: "prompt" }, [notice]) : null,
    blank ? el("div", { class: "empty" }, [
      el("strong", {}, ["No prescription yet"]),
      el("p", {}, ["Tap Boliye and speak the visit, or run a sample visit from the left."]),
    ]) : null,
    state.visit.language === "mr" || state.visit.language === "ta"
      ? el("p", { class: "fine" }, [
          state.keys?.sarvam
            ? "Sarvam transcribes this language. Answers stay in Hindi."
            : "Sarvam key not set. Answers stay in Hindi.",
        ])
      : null,
    state.readback ? el("div", { class: "readback" }, [state.readback]) : null,
    ...(draft?.medicines || []).map(medicineCard),
    draft && !sent ? el("button", {
      class: "approve",
      type: "button",
      disabled: blocked.length ? "true" : null,
      onclick: async () => {
        const data = await post("/api/approve");
        notice = data.ok ? "Mock WhatsApp par chala gaya." : (data.error || "Not sent");
        if (data.ok) {
          const note = data.messages.at(-1)?.voiceText;
          speak(note, "hi-IN");
          tab = "patient";
        }
        render();
      },
    }, [blocked.length ? "Yellow fields first" : "Approve and send"]) : null,
    sent && last ? el("div", { class: "sent" }, [
      el("strong", {}, [state.keys.whatsapp ? "WhatsApp key is set. Kept on the mock phone." : "WhatsApp key not set. Mock inbox:"]),
      el("p", {}, [last.voiceText]),
    ]) : null,
    ...(state.inbox || []).slice(0, 3).map((item) => el("div", { class: item.level === "urgent" ? "inbox urgent" : "inbox" }, [
      item.level === "urgent" ? "Urgent from the patient: " : "Patient asked off the parchi: ",
      item.text,
    ])),
  ]);
}

function patientPanel() {
  const message = state.messages.at(-1);
  if (!message) {
    return el("section", {}, [
      el("div", { class: "empty" }, [
        el("strong", {}, ["Parchi not sent yet"]),
        el("p", {}, ["The doctor has not approved this visit. Go back to Doctor, finish the cards, then Approve and send."]),
      ]),
    ]);
  }
  return el("section", {}, [
    message.diagnosis ? el("p", { class: "hint" }, [message.diagnosis.hi || message.diagnosis.en]) : null,
    el("div", { class: "voice" }, [
      el("span", {}, ["Voice note"]),
      el("button", { type: "button", onclick: () => speak(message.voiceText, "hi-IN") }, ["Sunaiye"]),
    ]),
    el("p", { class: "voice-text" }, [message.voiceText]),
    ...message.medicines.map((medicine) => el("div", { class: "patient-med" }, [
      el("span", { class: `swatch ${medicine.color?.code || "white"}` }),
      el("div", {}, [
        el("h3", {}, [`${medicine.color?.hi || ""} goli · ${medicine.name}`]),
        el("p", {}, [[
          medicine.strength?.text,
          medicine.time?.hi || medicine.frequency?.hi,
          medicine.food?.hi,
          medicine.duration?.hi,
        ].filter(Boolean).join(" · ")]),
      ]),
    ])),
    el("div", { class: "record-wrap" }, [
      el("button", {
        class: recording ? "record live" : "record ask",
        type: "button",
        onclick: toggleRecord,
      }, [recording ? "Ruko" : "Poochiye"]),
      el("p", { class: "hint" }, ["Ask about any medicine. Answers stay inside the approved parchi."]),
    ]),
    el("p", { class: "heard", id: "heard" }, []),
    answer ? el("div", { class: answer.kind === "emergency" ? "answer emergency" : "answer" }, [answer.text]) : null,
    answer?.note ? el("p", { class: "fine" }, [answer.note]) : null,
  ]);
}

async function ask(question) {
  heard = question;
  const data = await post("/api/ask", { question });
  answer = { text: data.answer, kind: data.kind, note: data.note };
  speak(data.answer, /[\u0900-\u097F]|goli|khane|nahi/.test(data.answer) ? "hi-IN" : "en-IN");
  render();
}

function runSample(sample) {
  return async () => {
    recording = false;
    stopMeter();
    heard = sample.text;
    interim = "";
    const data = await post("/api/parse", { transcript: sample.text });
    notice = data.prompt || "";
    speakResult(data);
    render();
  };
}

function rail() {
  const doctor = tab === "doctor";
  const message = state.messages.at(-1);
  const items = doctor
    ? SAMPLES.map((sample) => el("button", { class: "sample", type: "button", onclick: runSample(sample) }, [sample.label]))
    : message
      ? QUESTIONS.map((question) => el("button", { class: "sample", type: "button", onclick: () => ask(question) }, [question]))
      : [];
  return el("aside", { class: "rail" }, [
    el("p", { class: "kicker" }, [doctor ? "This visit" : "Patient phone"]),
    el("h2", {}, [doctor ? "Visit details" : "Ask the parchi"]),
    el("p", { class: "lede" }, [doctor
      ? "Speak the checkup. WisprMD turns it into medicine cards and a Hindi voice note."
      : "Answers come only from the approved parchi. Tap a question or speak your own."]),
    doctor ? visitFields() : null,
    items.length
      ? el("div", { class: "rail-block" }, [
          el("p", { class: "kicker" }, [doctor ? "Sample visits" : "Suggested questions"]),
          el("div", { class: "samples" }, items),
        ])
      : null,
    el("p", { class: "fine" }, ["Audio is not stored. Parsing stays on this machine."]),
  ]);
}

function stage() {
  const doctor = tab === "doctor";
  const message = state.messages.at(-1);
  const title = doctor
    ? "Speak the prescription"
    : message
      ? `${message.patientName.split(" ")[0]} ki parchi`
      : "Patient parchi";
  return el("section", { class: "stage" }, [
    el("header", { class: "stage-head" }, [
      el("div", {}, [
        el("p", { class: "kicker" }, [doctor ? "Consultation" : "Patient phone"]),
        el("h2", {}, [title]),
      ]),
      newVisitButton(),
    ]),
    doctor ? doctorPanel() : patientPanel(),
  ]);
}

function tabButton(id, label) {
  const on = tab === id;
  return el("button", {
    class: on ? "tab on" : "tab",
    type: "button",
    role: "tab",
    "aria-selected": on ? "true" : "false",
    onclick: () => { tab = id; render(); },
  }, [label]);
}

function render() {
  document.querySelector("#tabs").replaceChildren(tabButton("doctor", "Doctor"), tabButton("patient", "Patient"));
  document.querySelector("#status").replaceChildren(statusLine());
  app.replaceChildren(el("div", { class: "workspace" }, [rail(), stage()]));
  paintHeard();
}

async function boot() {
  const response = await fetch("/api/state");
  state = await response.json();
  render();
}

boot();
