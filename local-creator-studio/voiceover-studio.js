/* Standalone narration editor and long-form voice generation. */
(() => {
  'use strict';

  const $ = selector => document.querySelector(selector);
  const text = $('#voiceoverText');
  const voice = $('#voiceoverVoice');
  const generateButton = $('#generateVoiceover');
  const status = $('#voiceoverStatus');
  const output = $('#voiceoverOutput');
  const player = $('#voiceoverPlayer');
  let audioUrl = '';
  let timer = 0;

  function setStatus(message, state = '') {
    status.textContent = message;
    status.className = `voiceover-status${state ? ` ${state}` : ''}`;
  }

  function updateCounts() {
    const value = text.value.trim();
    const words = value ? value.split(/\s+/).length : 0;
    $('#voiceoverCounts').textContent = `${words.toLocaleString()} words · ${text.value.length.toLocaleString()} characters`;
  }

  function syncVoices() {
    const source = $('#voice');
    if (!source) return;
    const selected = voice.value;
    voice.innerHTML = source.innerHTML;
    if ([...voice.options].some(option => option.value === selected && !option.parentElement.disabled)) voice.value = selected;
    showVoiceName();
  }

  const fullName = document.createElement('span');
  fullName.className = 'voice-name';
  voice.before(fullName);
  fullName.append(voice);
  const caption = document.createElement('span');
  caption.setAttribute('aria-hidden','true');
  fullName.append(caption);
  function showVoiceName() {
    caption.textContent = voice.selectedOptions[0]?.textContent || '';
    voice.title = caption.textContent;
  }
  voice.addEventListener('change', showVoiceName);

  async function generateVoiceover() {
    const script = text.value.trim();
    if (!script) { setStatus('Enter narration text before generating.', 'error'); return; }
    if (location.protocol === 'file:') { setStatus('Start the app with run-local.ps1, then open its local page to generate speech.', 'error'); return; }


    const started = Date.now();
    generateButton.disabled = true;
    text.disabled = true;
    $('#cleanVoiceoverText').disabled = $('#clearVoiceoverText').disabled = true;
    voice.disabled = true;
    $('#voiceoverPace').disabled = true;
    generateButton.textContent = 'Generating narration…';
    setStatus(`Generating narration…`);
    timer = window.setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      status.textContent = `Generating narration… ${elapsed} elapsed.`;
    }, 1000);

    try {
      const response = await fetch('/api/voiceover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: script, voice: voice.value, rate: Number($('#voiceoverPace').value) || 0 })
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({ error: 'Voice generation failed.' }));
        throw new Error(result.error || 'Voice generation failed.');
      }
      const blob = await response.blob();
      if (!blob.size) throw new Error('Speech synthesis returned an empty audio file.');
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioUrl = URL.createObjectURL(blob);
      player.src = audioUrl;
      const filename = script.split(/\s+/).slice(0, 6).join('-').replace(/[^\p{L}\p{N}-]/gu, '').slice(0, 48) || 'narration';
      $('#downloadVoiceover').href = audioUrl;
      $('#downloadVoiceover').download = `${filename}.wav`;
      output.hidden = false;
      const seconds = Math.floor((Date.now() - started) / 1000);
      setStatus(`WAV ready · Generated in ${seconds}s.`, 'ok');
    } catch (error) {
      setStatus(error.message || 'Voice generation failed.', 'error');
    } finally {
      window.clearInterval(timer);
      timer = 0;
      generateButton.disabled = false;
      text.disabled = false;
      $('#cleanVoiceoverText').disabled = $('#clearVoiceoverText').disabled = false;
      voice.disabled = false;
      $('#voiceoverPace').disabled = false;
      generateButton.textContent = 'Generate voice-over';
    }
  }

  text.addEventListener('input', () => {
    updateCounts();
    setStatus(text.value.trim() ? 'Usual keyboard shortcuts work here.' : 'Enter narration to begin.');
  });
  $('#cleanVoiceoverText').addEventListener('click', () => {
    text.value = text.value.split(/\r?\n/).map(line => line.replace(/[\t ]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    updateCounts();
    setStatus('Cleaned extra spaces and blank lines.');
  });
  $('#clearVoiceoverText').addEventListener('click', () => {
    text.value = '';
    updateCounts();
    setStatus('Narration text cleared.');
    text.focus();
  });
  $('#voiceoverPace').addEventListener('input', event => { $('#voiceoverPaceOut').value = event.target.value; });
  generateButton.addEventListener('click', generateVoiceover);
  $('#voice').addEventListener('change', syncVoices);
  new MutationObserver(syncVoices).observe($('#voice'), { childList: true, subtree: true });
  syncVoices();
  updateCounts();
})();
