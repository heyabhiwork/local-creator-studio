/* Independent image-to-video editor. Narration is an optional shared audio track; audioTrack remains the per-scene extension point. */
(() => {
  'use strict';

  const MAX_IMAGES = 20;
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const FPS = 24;
  const ACCEPTED = new Map([
    ['image/jpeg', ['.jpg', '.jpeg']],
    ['image/png', ['.png']],
    ['image/webp', ['.webp']]
  ]);
  const $ = selector => document.querySelector(selector);
  const canvas = $('#imageVideoCanvas');
  const context = canvas.getContext('2d');
  const scenesEl = $('#imageScenes');
  const fileInput = $('#imageFiles');
  const generateButton = $('#generateImageVideo');
  const uploadError = $('#imageError');
  const renderStatus = $('#imageRenderStatus');
  const aspectSelect = $('#imageAspect');
  let scenes = [];
  let rendering = false;
  let uploading = false;
  let renderStartedAt = 0;
  let rafId = 0;
  let previewStartedAt = performance.now();
  let imageVoiceUrl = '';

  function setMode(imageMode) {
    if (rendering) return;
    $('#voiceoverMode').hidden = true;
    document.body.classList.remove('audio-only');
    document.querySelector('.history').hidden = false;
    document.querySelector('.rules').hidden = false;
    $('#textMode').hidden = imageMode;
    $('#imageMode').hidden = !imageMode;
    $('#textModeButton').setAttribute('aria-pressed', String(!imageMode));
    $('#imageModeButton').setAttribute('aria-pressed', String(imageMode));
    $('#voiceoverModeButton').setAttribute('aria-pressed', 'false');
    if (imageMode) {
      previewStartedAt = performance.now();
      if (!rafId) rafId = requestAnimationFrame(previewFrame);
    } else if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function showUploadError(message) {
    uploadError.textContent = message;
    uploadError.className = `image-status${message ? ' error' : ''}`;
  }

  function showRenderStatus(message, state = '') {
    renderStatus.textContent = message;
    renderStatus.className = `image-status${state ? ` ${state}` : ''}`;
  }

  function getDuration(scene) {
    const value = Number(scene.duration);
    return Number.isFinite(value) ? Math.min(30, Math.max(1, value)) : 3;
  }

  function totalSeconds(items = scenes) {
    return items.reduce((sum, scene) => sum + getDuration(scene), 0);
  }

  function updateTotals() {
    const seconds = totalSeconds();
    $('#imageTotal').textContent = `${scenes.length} scene${scenes.length === 1 ? '' : 's'} · ${seconds.toFixed(1).replace(/\.0$/, '')} seconds`;
    $('#imageSceneCount').textContent = `${scenes.length} / ${MAX_IMAGES} images`;
    generateButton.disabled = !scenes.length || uploading || rendering;
  }

  function createSceneCard(scene, index) {
    const card = document.createElement('article');
    card.className = 'image-scene';

    const preview = document.createElement('img');
    preview.src = scene.url;
    preview.alt = `Scene ${index + 1}: ${scene.file.name}`;
    card.append(preview);

    const fields = document.createElement('div');
    fields.className = 'image-scene-fields';
    const top = document.createElement('div');
    top.className = 'image-scene-top';
    const name = document.createElement('strong');
    name.textContent = `${index + 1}. ${scene.file.name}`;
    name.title = scene.file.name;
    const actions = document.createElement('div');
    actions.className = 'image-scene-actions';
    actions.append(
      actionButton('↑', `Move ${scene.file.name} up`, 'up', index, index === 0 || rendering),
      actionButton('↓', `Move ${scene.file.name} down`, 'down', index, index === scenes.length - 1 || rendering),
      actionButton('Remove', `Remove ${scene.file.name}`, 'remove', index, rendering)
    );
    top.append(name, actions);

    const settings = document.createElement('div');
    settings.className = 'image-scene-settings';
    const durationLabel = document.createElement('label');
    durationLabel.textContent = 'Duration (sec)';
    const durationInput = document.createElement('input');
    durationInput.type = 'number';
    durationInput.min = '1';
    durationInput.max = '30';
    durationInput.step = '0.5';
    durationInput.value = String(scene.duration);
    durationInput.setAttribute('aria-label', `Scene ${index + 1} duration in seconds`);
    durationInput.disabled = rendering;
    durationInput.addEventListener('change', () => {
      const value = Number(durationInput.value);
      if (!Number.isFinite(value) || value < 1 || value > 30) {
        showUploadError('Scene duration must be between 1 and 30 seconds.');
        durationInput.value = String(scene.duration);
        return;
      }
      scene.duration = value;
      showUploadError('');
      updateTotals();
    });
    durationLabel.append(durationInput);

    const captionLabel = document.createElement('label');
    captionLabel.className = 'caption-input';
    captionLabel.textContent = 'Caption or title (optional)';
    const captionInput = document.createElement('input');
    captionInput.type = 'text';
    captionInput.maxLength = 160;
    captionInput.value = scene.caption;
    captionInput.placeholder = 'Add text for this scene';
    captionInput.setAttribute('aria-label', `Scene ${index + 1} caption`);
    captionInput.disabled = rendering;
    captionInput.addEventListener('input', () => { scene.caption = captionInput.value; });
    captionLabel.append(captionInput);

    settings.append(durationLabel, captionLabel);
    fields.append(top, settings);
    card.append(fields);
    return card;
  }

  function actionButton(label, accessibleName, action, index, disabled) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('aria-label', accessibleName);
    button.dataset.action = action;
    button.dataset.index = String(index);
    button.disabled = disabled;
    return button;
  }

  function renderSceneList() {
    scenesEl.replaceChildren();
    if (!scenes.length) {
      const empty = document.createElement('div');
      empty.className = 'image-empty';
      empty.textContent = 'Choose one or more images to start your video.';
      scenesEl.append(empty);
    } else {
      scenes.forEach((scene, index) => scenesEl.append(createSceneCard(scene, index)));
    }
    updateTotals();
  }

  function extension(name) {
    const match = name.toLowerCase().match(/\.[^.]+$/);
    return match ? match[0] : '';
  }

  function validateFile(file) {
    const ext = extension(file.name);
    const validExtensions = [...ACCEPTED.values()].flat();
    if (!validExtensions.includes(ext)) {
      return `${file.name}: use a JPG, PNG, or WEBP image.`;
    }
    if (file.type && (!ACCEPTED.has(file.type.toLowerCase()) || !ACCEPTED.get(file.type.toLowerCase()).includes(ext))) {
      return `${file.name}: the file contents do not match a supported JPG, PNG, or WEBP type.`;
    }
    if (file.size > MAX_FILE_BYTES) return `${file.name}: images must be 10 MB or smaller.`;
    if (file.size === 0) return `${file.name}: this file is empty.`;
    return '';
  }

  function decodeImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('The image could not be opened. It may be damaged or use an unsupported encoding.'));
      image.src = url;
    });
  }

  async function addFiles(fileList) {
    if (uploading || rendering) return;
    const messages = [];
    uploading = true;
    updateTotals();
    try {
      for (const file of fileList) {
        if (scenes.length >= MAX_IMAGES) {
          messages.push(`Only ${MAX_IMAGES} images are allowed. Remove an image before adding more.`);
          break;
        }
        const invalid = validateFile(file);
        if (invalid) {
          messages.push(invalid);
          continue;
        }
        let url = '';
        try {
          url = URL.createObjectURL(file);
          const image = await decodeImage(url);
          const pixels = image.naturalWidth * image.naturalHeight;
          if (pixels > 32000000 || scenes.reduce((n,s)=>n+s.image.naturalWidth*s.image.naturalHeight,pixels)>96000000) {
            throw new Error('Resize images to at most 32 megapixels each and 96 megapixels in total.');
          }
          scenes.push({
            id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`,
            file,
            url,
            image,
            duration: 3,
            caption: '',
            // Future per-scene voice/audio attachment point. Image mode stays silent for now.
            audioTrack: null
          });
        } catch (error) {
          if (url) URL.revokeObjectURL(url);
          messages.push(`${file.name}: ${error.message || 'the image could not be loaded.'}`);
        }
      }
    } catch {
      messages.push('The selected images could not be uploaded. Please try again.');
    } finally {
      uploading = false;
      renderSceneList();
      fileInput.value = '';
      if (scenes.length) {
        previewStartedAt = performance.now();
        showRenderStatus('Images ready. Add optional narration below, or export a silent video.', 'ok');
        if (!$('#imageMode').hidden && !rafId) rafId = requestAnimationFrame(previewFrame);
      }
      showUploadError(messages.join(' '));
    }
  }

  function handleSceneAction(event) {
    const button = event.target.closest('button[data-action]');
    if (!button || rendering) return;
    const index = Number(button.dataset.index);
    const action = button.dataset.action;
    if (!Number.isInteger(index) || index < 0 || index >= scenes.length) return;
    if (action === 'remove') {
      URL.revokeObjectURL(scenes[index].url);
      scenes.splice(index, 1);
    } else if (action === 'up' && index > 0) {
      [scenes[index - 1], scenes[index]] = [scenes[index], scenes[index - 1]];
    } else if (action === 'down' && index < scenes.length - 1) {
      [scenes[index + 1], scenes[index]] = [scenes[index], scenes[index + 1]];
    }
    renderSceneList();
    previewStartedAt = performance.now();
    showUploadError('');
  }

  function sceneAt(items, elapsedMs) {
    let remaining = Math.max(0, elapsedMs);
    for (let index = 0; index < items.length; index += 1) {
      const durationMs = getDuration(items[index]) * 1000;
      if (remaining < durationMs || index === items.length - 1) {
        return { scene: items[index], index, progress: Math.min(1, remaining / durationMs) };
      }
      remaining -= durationMs;
    }
    return null;
  }

  function wrapText(text, maxWidth) {
    const words = text.trim().split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && context.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else line = candidate;
    }
    if (line) lines.push(line);
    return lines.slice(0, 3);
  }

  function drawScene(scene, index, progress, sceneCount) {
    const width = canvas.width;
    const height = canvas.height;
    context.fillStyle = '#172522';
    context.fillRect(0, 0, width, height);
    if (scene?.image) {
      const image = scene.image;
      const coverScale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
      const selectedMotion = $('#imageMotion').value;
      const motionText = $('#imageMotionPrompt').value.toLowerCase();
      const motion = selectedMotion === 'prompt'
        ? /pan\s+right|move\s+right/.test(motionText) ? 'pan-right'
          : /pan\s+left|move\s+left/.test(motionText) ? 'pan-left'
            : /zoom\s+out|pull\s+out/.test(motionText) ? 'pull'
              : /drift/.test(motionText) ? 'drift' : 'push'
        : selectedMotion;
      const zoomChange = motion === 'push' ? progress * 0.045 : motion === 'pull' ? -progress * 0.03 : progress * 0.015;
      const scale = coverScale * (1 + zoomChange);
      const drawWidth = image.naturalWidth * scale;
      const drawHeight = image.naturalHeight * scale;
      const drift = progress * Math.min(width, height) * 0.018;
      const direction = motion === 'pan-right' ? 1 : motion === 'drift' ? Math.sin(progress * Math.PI) : -1;
      const x = (width - drawWidth) / 2 + drift * direction;
      const y = (height - drawHeight) / 2 + (motion === 'drift' ? Math.sin(progress * Math.PI) * drift * 0.45 : 0);
      context.drawImage(image, x, y, drawWidth, drawHeight);
      if (scene.caption.trim()) {
        context.font = `600 ${Math.round(Math.min(width, height) * 0.044)}px system-ui, "Noto Sans Devanagari", sans-serif`;
        const lines = wrapText(scene.caption, width * 0.84);
        const lineHeight = Math.round(Math.min(width, height) * 0.057);
        const padding = Math.round(Math.min(width, height) * 0.035);
        const boxHeight = lines.length * lineHeight + padding * 2;
        const boxY = height - boxHeight - Math.round(height * 0.07);
        context.fillStyle = '#101914bd';
        roundRect(context, width * 0.06, boxY, width * 0.88, boxHeight, 16);
        context.fill();
        context.fillStyle = '#fff';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        lines.forEach((line, lineIndex) => context.fillText(line, width / 2, boxY + padding + lineHeight * (lineIndex + 0.5), width * 0.82));
      }
      context.fillStyle = '#ffffffcc';
      context.font = `600 ${Math.round(Math.min(width, height) * 0.022)}px system-ui, sans-serif`;
      context.textAlign = 'right';
      context.textBaseline = 'top';
      context.fillText(`${index + 1} / ${sceneCount}`, width - width * 0.045, height * 0.035);
    } else {
      context.fillStyle = '#f7f4ec';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.font = `600 ${Math.round(Math.min(width, height) * 0.05)}px system-ui, sans-serif`;
      context.fillText('Add images to preview your video', width / 2, height / 2, width * 0.85);
    }
  }

  function roundRect(ctx, x, y, width, height, radius) {
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, radius);
  }

  function previewFrame(now) {
    rafId = 0;
    if (rendering) return;
    if ($('#imageMode').hidden) return;
    if (!scenes.length) {
      drawScene(null, 0, 0, 0);
      return;
    }
    const total = totalSeconds() * 1000;
    const current = sceneAt(scenes, (now - previewStartedAt) % total);
    drawScene(current.scene, current.index, current.progress, scenes.length);
    rafId = requestAnimationFrame(previewFrame);
  }

  function configureAspect() {
    const [ratioWidth, ratioHeight] = aspectSelect.value.split(':').map(Number);
    const shortSide = Number($('#imageResolution').value);
    if (ratioWidth > ratioHeight) {
      canvas.height = shortSide;
      canvas.width = Math.round(shortSide * ratioWidth / ratioHeight);
    } else {
      canvas.width = shortSide;
      canvas.height = Math.round(shortSide * ratioHeight / ratioWidth);
    }
    canvas.style.aspectRatio = `${ratioWidth}/${ratioHeight}`;
    if (scenes.length) drawScene(scenes[0], 0, 0, scenes.length);
  }

  async function generateVideo() {
    if (rendering || !scenes.length) return;
    if (!canvas.captureStream || typeof MediaRecorder === 'undefined') {
      showRenderStatus('Video export is not supported by this browser. Please use a current version of Chrome or Edge.', 'error');
      return;
    }

    const snapshot = scenes.map(scene => ({ ...scene, duration: getDuration(scene) }));
    let durationMs = snapshot.reduce((sum, scene) => sum + scene.duration * 1000, 0);
    let stream;
    let canvasStream;
    let audioStream;
    let recorder;
    let job = null;
    rendering = true;
    generateButton.disabled = true;
    const narrationText = $('#imageVoiceScript').value.trim();
    showRenderStatus(narrationText ? 'Preparing narration…' : 'Waiting for the local renderer…');
    renderSceneList();

    try {
      const captions = snapshot.map((scene, index) => scene.caption.trim() || `Scene ${index + 1}: ${scene.file.name.replace(/\.[^.]+$/, '')}`);
      const motionPrompt = $('#imageMotionPrompt').value.trim();
      job = await window.LocalStudioJobs.submit({
        mode: 'image', title: (motionPrompt || captions[0]).slice(0, 64), prompt: [motionPrompt, ...captions].filter(Boolean).join('\n'),
        settings: { aspectRatio: aspectSelect.value, resolution: Number($('#imageResolution').value), motion: $('#imageMotion').value, duration: totalSeconds(snapshot), scenes: snapshot.length, audio: !!narrationText },
      });
      await window.LocalStudioJobs.setStatus(job.id, 'processing', 12, 'Preparing uploaded images and the local video renderer.');
      let imageAudio = $('#imageVoiceAudio');
      if (narrationText) {
        requireLocalServer();
        const audioBlob = await requestImageNarration();
        if (imageVoiceUrl) URL.revokeObjectURL(imageVoiceUrl);
        imageVoiceUrl = URL.createObjectURL(audioBlob);
        imageAudio.src = imageVoiceUrl;
        await new Promise((resolve, reject) => {
          imageAudio.onloadedmetadata = resolve;
          imageAudio.onerror = () => reject(new Error('Could not load the generated narration audio.'));
        });
        durationMs = Math.max(durationMs, imageAudio.duration * 1000 + 250);
      }
      await window.LocalStudioJobs.setStatus(job.id, 'processing', 20, 'Rendering image scenes in your browser.');
      canvasStream = canvas.captureStream(FPS);
      const tracks = [...canvasStream.getVideoTracks()];
      if (narrationText) {
        const capture = imageAudio.captureStream || imageAudio.mozCaptureStream;
        if (!capture) throw new Error('This browser cannot attach the voice track. Use a current version of Chrome or Edge.');
        audioStream = capture.call(imageAudio);
        const audioTracks = audioStream.getAudioTracks();
        if (!audioTracks.length) throw new Error('The browser did not expose the generated voice track.');
        tracks.push(...audioTracks);
      }
      stream = new MediaStream(tracks);
      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
        ? 'video/webm;codecs=vp9,opus'
        : 'video/webm';
      recorder = new MediaRecorder(stream, { mimeType });
      const chunks = [];
      recorder.ondataavailable = event => { if (event.data?.size) chunks.push(event.data); };
      const finished = new Promise((resolve, reject) => {
        recorder.onstop = resolve;
        recorder.onerror = event => reject(event.error || new Error('The browser could not finish recording this video.'));
      });

      recorder.start(250);
      renderStartedAt = performance.now();
      if (narrationText) await imageAudio.play();
      let lastProgressAt = 0;
      let lastReportedScene = -1;
      let lastJobProgress = 20;
      await new Promise((resolve, reject) => {
        const frame = now => {
          rafId = 0;
          const elapsed = Math.min(durationMs, now - renderStartedAt);
          const current = sceneAt(snapshot, elapsed);
          drawScene(current.scene, current.index, current.progress, snapshot.length);
          if (current.index !== lastReportedScene || now - lastProgressAt >= 400) {
            showRenderStatus(`Rendering scene ${current.index + 1} of ${snapshot.length}…`);
            lastReportedScene = current.index;
            lastProgressAt = now;
            const progress = Math.min(90, 20 + Math.round(70 * elapsed / durationMs));
            if (progress >= lastJobProgress + 8 || elapsed >= durationMs) {
              lastJobProgress = progress;
              window.LocalStudioJobs.setStatus(job.id, 'processing', progress, `Rendering scene ${current.index + 1} of ${snapshot.length}…`).catch(() => {});
            }
          }
          if (elapsed >= durationMs) {
            if (recorder.state !== 'inactive') recorder.stop();
            resolve();
          } else {
            rafId = requestAnimationFrame(frame);
          }
        };
        try { rafId = requestAnimationFrame(frame); } catch (error) { reject(error); }
      });
      await finished;

      const blob = new Blob(chunks, { type: 'video/webm' });
      if (!blob.size) throw new Error('The video was empty. Please try generating it again.');
      await window.LocalStudioJobs.saveResult(job.id, blob);
      if (narrationText) imageAudio.pause();
      showRenderStatus(`Video ready: ${snapshot.length} image scenes, ${(durationMs / 1000).toFixed(1).replace(/\.0$/, '')} seconds${narrationText ? ', with narration' : ', silent'}. Use the player or download link above.`, 'ok');
    } catch (error) {
      $('#imageVoiceAudio').pause();
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      showRenderStatus(error.message || 'Video generation failed. Please try again.', 'error');
      if (job) window.LocalStudioJobs.setStatus(job.id, 'failed', 0, 'The local renderer could not finish this video.', error.message || 'Video generation failed.').catch(() => {});
    } finally {
      if (canvasStream) canvasStream.getTracks().forEach(track => track.stop());
      if (stream) stream.getTracks().forEach(track => track.stop());
      if (audioStream) audioStream.getTracks().forEach(track => track.stop());
      rendering = false;
      renderSceneList();
      previewStartedAt = performance.now();
      if (!$('#imageMode').hidden && !rafId) rafId = requestAnimationFrame(previewFrame);
    }
  }

  function requireLocalServer() {
    if (location.protocol === 'file:') throw new Error('Open the studio from http://127.0.0.1:8765 using run-local.ps1 to use the local voice service.');
  }

  async function requestImageNarration() {
    requireLocalServer();
    const text = $('#imageVoiceScript').value.trim();
    if (!text) throw new Error('Add a narration script first.');
    const response = await fetch('/api/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: $('#imageVoice').value, rate: Number($('#imagePace').value) || 0 })
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({ error: 'Speech synthesis failed.' }));
      throw new Error(data.error || 'Speech synthesis failed.');
    }
    return response.blob();
  }

  async function postJson(path, payload) {
    requireLocalServer();
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await response.json().catch(() => ({ error: 'The local server returned an invalid response.' }));
    if (!response.ok) throw new Error(data.error || 'The Gemini request failed.');
    return data;
  }

  async function draftImageText() {
    const button = $('#imageGeminiAssist');
    if (!scenes.length) { showRenderStatus('Add at least one image before drafting captions.', 'error'); return; }
    button.disabled = true;
    button.textContent = 'Drafting with Gemini…';
    try {
      const result = await postJson('/api/gemini/image-assist', {
        language: /[\u0900-\u097F]/.test($('#imageVoiceScript').value) ? 'Hindi' : 'English',
        scenes: scenes.map(scene => ({ name: scene.file.name, caption: scene.caption }))
      });
      scenes.forEach((scene, index) => { scene.caption = result.captions[index]; });
      $('#imageVoiceScript').value = result.narration;
      renderSceneList();
      showRenderStatus('Gemini drafted captions and narration. Review and edit them before export.', 'ok');
    } catch (error) { showRenderStatus(error.message || 'Gemini could not draft image text.', 'error'); }
    finally { button.disabled = false; button.textContent = 'Draft image captions + voice-over with Gemini'; }
  }

  async function previewImageVoice() {
    const audio = $('#imageVoiceAudio');
    try {
      showRenderStatus($('#imageVoice').value.startsWith('gemini:') ? 'Generating Gemini voice preview…' : 'Preparing local voice preview…');
      const blob = await requestImageNarration();
      if (imageVoiceUrl) URL.revokeObjectURL(imageVoiceUrl);
      imageVoiceUrl = URL.createObjectURL(blob);
      audio.src = imageVoiceUrl;
      await audio.play();
      showRenderStatus($('#imageVoice').value.startsWith('gemini:') ? 'Playing Gemini voice preview.' : 'Playing local voice-over preview.', 'ok');
    } catch (error) { showRenderStatus(error.message || 'Voice preview failed.', 'error'); }
  }

  function draftImageVoiceLocally() {
    const captions = scenes.map((scene, index) => scene.caption.trim() || `Scene ${index + 1}: ${scene.file.name.replace(/\.[^.]+$/, '')}`).join('. ');
    if (!captions.trim()) { showRenderStatus('Add images or captions first.', 'error'); return; }
    $('#imageVoiceScript').value = captions;
    showRenderStatus('Narration draft created from the image captions. Edit it before export.', 'ok');
  }

  function syncImageVoices() {
    const source = $('#voice');
    const target = $('#imageVoice');
    if (!source || !target) return;
    const prior = target.value;
    target.innerHTML = source.innerHTML;
    if ([...target.options].some(option => option.value === prior && !option.parentElement.disabled)) target.value = prior;
  }

  $('#textModeButton').addEventListener('click', () => setMode(false));
  $('#imageModeButton').addEventListener('click', () => setMode(true));
  $('#voiceoverModeButton').addEventListener('click', () => {
    if (rendering) return;
    setMode(false);
    $('#textMode').hidden = true;
    $('#voiceoverMode').hidden = false;
    document.body.classList.add('audio-only');
    document.querySelector('.history').hidden = true;
    document.querySelector('.rules').hidden = true;
    $('#textModeButton').setAttribute('aria-pressed', 'false');
    $('#voiceoverModeButton').setAttribute('aria-pressed', 'true');
  });
  fileInput.addEventListener('change', () => { if (fileInput.files?.length) addFiles([...fileInput.files]); });
  const dropZone = $('#imageDropZone');
  for (const eventName of ['dragenter', 'dragover']) dropZone.addEventListener(eventName, event => { event.preventDefault(); dropZone.classList.add('dragover'); });
  for (const eventName of ['dragleave', 'dragend']) dropZone.addEventListener(eventName, () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', event => { event.preventDefault(); dropZone.classList.remove('dragover'); if (event.dataTransfer?.files?.length) addFiles([...event.dataTransfer.files]); });
  scenesEl.addEventListener('click', handleSceneAction);
  aspectSelect.addEventListener('change', configureAspect);
  $('#imageResolution').addEventListener('change', configureAspect);
  $('#imageMotion').addEventListener('change', () => { if (scenes.length) drawScene(scenes[0], 0, 0, scenes.length); });
  $('#imageMotionPrompt').addEventListener('input', () => { if (scenes.length) drawScene(scenes[0], 0, 0, scenes.length); });
  generateButton.addEventListener('click', generateVideo);
  $('#previewImageVoice').addEventListener('click', previewImageVoice);
  $('#imageGeminiAssist').addEventListener('click', draftImageText);
  $('#imageDraftVoice').addEventListener('click', draftImageVoiceLocally);
  $('#imagePace').addEventListener('input', () => { $('#imagePaceOut').value = $('#imagePace').value; });
  $('#voice').addEventListener('change', syncImageVoices);
  new MutationObserver(syncImageVoices).observe($('#voice'), { childList: true, subtree: true });
  syncImageVoices();
  configureAspect();
  renderSceneList();
  drawScene(null, 0, 0, 0);
  rafId = requestAnimationFrame(previewFrame);

  // Public, reusable surface for future scene-editor controls; audioTrack is intentionally unused.
  window.ImageToVideoStudio = Object.freeze({
    setMode,
    getScenes: () => scenes.map(({ id, file, duration, caption, audioTrack }) => ({ id, file, duration, caption, audioTrack })),
    generateVideo
  });
})();
