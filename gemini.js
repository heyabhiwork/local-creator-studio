// No credentials in the page, URL, cookies or browser storage.
window.StudioGemini = (() => {
  'use strict';
  let key = '';
  let session = new AbortController();
  const host = 'https://generativelanguage.googleapis.com/v1beta/';
  const input = document.getElementById('geminiKey');
  const state = document.getElementById('geminiState');
  const settings = document.getElementById('geminiSettings');

  function configure(value) {
    session.abort();
    session = new AbortController();
    key = value;
    input.value = '';
    state.textContent = key ? 'Key set for this tab. Google will check it on first use.' :
      'Add your key for speech or drafting. Silent video works without a key.';
    state.className = key ? 'gemini-state ok' : 'gemini-state';
    document.getElementById('keySummary').textContent = key ? 'Key set for this tab' : 'Add your own API key';
    document.getElementById('forgetGeminiKey').disabled = !key;
  }
  function requireKey() {
    if (key) return;
    settings.open = true;
    input.focus();
    throw new Error('Add a Gemini API key above to use narration or drafting.');
  }
  document.getElementById('saveGeminiKey').onclick = () => {
    const next = input.value.trim();
    if (!/^[!-~]{10,512}$/.test(next)) {
      state.textContent = 'Enter your API key without spaces or quotation marks.';
      state.className = 'gemini-state error';
      return;
    }
    configure(next);
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('saveGeminiKey').click();
  });
  document.getElementById('forgetGeminiKey').onclick = () => configure('');
  window.addEventListener('pagehide', () => configure(''));
  configure('');

  async function request(endpoint, payload) {
    requireKey();
    const signal = AbortSignal.any([session.signal, AbortSignal.timeout(180000)]);
    let response;
    try {
      response = await fetch(host + endpoint, {
        method: 'POST', signal, credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: {'Content-Type': 'application/json', 'x-goog-api-key': key},
        body: JSON.stringify(payload)
      });
    } catch (error) {
      if (signal.aborted) throw new Error(signal.reason?.name === 'TimeoutError' ?
        'Google timed out. Try a shorter passage.' : 'Stopped because the API key changed.');
      throw new Error('Could not reach Google. Check your connection and browser settings.');
    }
    if (!response.ok) {
      const message = {
        400: 'Google rejected the request. Check your key, script and model access.',
        401: 'Google rejected the key. Replace it in Gemini add-ons.',
        403: 'Access denied. Check key restrictions and model access in Google AI Studio.',
        404: 'This model is unavailable for your project.',
        429: 'Gemini quota or rate limit reached. Check your usage and retry later.'
      }[response.status];
      throw new Error(message || 'Gemini returned HTTP ' + response.status + '. Try again later.');
    }
    return response.json();
  }

  async function draft(data) {
    const images = Array.isArray(data.scenes);
    const count = images ? data.scenes.length : data.shots;
    const name = images ? 'captions' : 'scenes';
    const instruction = images ?
      'Write one caption of up to 160 characters per image in order, based only on the supplied filenames and captions. Do not assume you can see the images. Respect the requested language.' :
      'Write a short storyboard in the requested style and language. Preserve the named characters, scene order and dialogue. Fit the narration to the requested duration. Use Devanagari for Hindi.';
    const result = await request('models/gemini-3.8-flash:generateContent', {
      contents:[{parts:[{text:instruction + ' Return JSON with ' + name + ' (exactly ' + count +
        ' strings) and narration (spoken words only, at most 4000 characters). Brief: ' + JSON.stringify(data)}]}],
      generationConfig:{responseMimeType:'application/json'}
    });
    let draft;
    try {
      draft = JSON.parse(result.candidates[0].content.parts.map(p => p.text || '').join(''));
    } catch { throw new Error('No usable draft received. Please revise the brief.'); }
    if (!Array.isArray(draft?.[name]) || draft[name].length !== count ||
        draft[name].some(s => typeof s !== 'string') || typeof draft.narration !== 'string') {
      throw new Error('The draft had an unexpected number of scenes or no narration. Please retry.');
    }
    return {[name]:draft[name].map(s=>s.slice(0,images?160:400)), narration:draft.narration.slice(0,4000)};
  }

  function passages(script) {
    const parts = [];
    let rest = script.trim();
    while (rest.length > 2400) {
      const prefix = rest.slice(0,2400);
      const stops = [...prefix.matchAll(/[.!?।]\s+|\n+/gu)];
      let end = stops.at(-1)?.index + 1;
      if (!(end >= 1200)) end = prefix.lastIndexOf(' ');
      if (end < 1) end = /[\uD800-\uDBFF]$/.test(prefix) ? 2399 : 2400;
      parts.push(rest.slice(0,end).trim());
      rest = rest.slice(end).trimStart();
    }
    if (rest) parts.push(rest);
    return parts;
  }

  // Decode WAVs individually to resample them, then join PCM under one WAV header.
  const rate = 24000;
  async function pcm(data) {
    const encoded = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const ctx = new OfflineAudioContext(1,1,rate);
    const audio = await ctx.decodeAudioData(encoded.buffer);
    const samples = new Int16Array(audio.length);
    const channels = Array.from({length:audio.numberOfChannels},(_,i)=>audio.getChannelData(i));
    for (let i=0; i<samples.length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      samples[i] = Math.round(Math.max(-1,Math.min(1,sample/channels.length))*32767);
    }
    return new Blob([samples]);
  }
  function wave(parts, size) {
    const header = new DataView(new ArrayBuffer(44));
    const label = (offset,text)=>[...text].forEach((ch,i)=>header.setUint8(offset+i,ch.charCodeAt(0)));
    label(0,'RIFF'); header.setUint32(4,36+size,true); label(8,'WAVEfmt ');
    header.setUint32(16,16,true); header.setUint16(20,1,true); header.setUint16(22,1,true);
    header.setUint32(24,rate,true); header.setUint32(28,rate*2,true);
    header.setUint16(32,2,true); header.setUint16(34,16,true);
    label(36,'data'); header.setUint32(40,size,true);
    return new Blob([header,...parts],{type:'audio/wav'});
  }
  async function speech(text, selected, pace, progress = ()=>{}) {
    requireKey();
    const token = session;
    const voice = selected.replace(/^gemini:/,'');
    const parts = passages(text);
    if (!parts.length) throw new Error('Enter narration text first.');
    const audio = [];
    let size = 0;
    for (const [i, passage] of parts.entries()) {
      if (token !== session) throw new Error('Stopped because the API key changed.');
      progress(i+1,parts.length);
      try {
        const style = Number(pace) === 0 ? 'at natural pace' :
          Math.abs(pace)*10 + '% ' + (pace<0 ? 'slower' : 'faster') + ' than normal';
        const result = await request('interactions',{
          model:'gemini-3.8-flash-tts', store:false,
          input:[{type:'user_input',content:[{type:'text',text:passage,
            annotations:[{type:'speech_metadata',style:'Warm, clear narration '+style+'. Read verbatim.'}]}]}],
          response_format:{type:'audio'},generation_config:{speech_config:[{voice}]}
        });
        const part = result.steps?.flatMap(step=>step.content||[]).findLast(p=>p.type==='audio'&&p.data);
        if (!part) throw new Error('No audio received. Try a shorter passage.');
        const chunk = await pcm(part.data);
        size += chunk.size;
        if (size > 1024**3) throw new Error('Audio exceeds 1 GiB. Split the script into separate exports.');
        audio.push(chunk);
      } catch (error) {
        throw new Error('Section '+(i+1)+' of '+parts.length+' — '+error.message);
      }
    }
    return wave(audio,size);
  }
  return Object.freeze({draft,speech});
})();
