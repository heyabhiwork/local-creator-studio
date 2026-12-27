/* Local generation job API and persistent results gallery. */
(() => {
  'use strict';

  const root = '/api/generations';
  const $ = selector => document.querySelector(selector);
  let pollTimer = 0;
  let activeId = '';
  let pollingId = '';

  async function jsonRequest(url, options = {}) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'The local generation service could not complete the request.');
    return data;
  }

  function updatePanel(job) {
    if (activeId && job.id !== activeId) return;
    const panel = $('#generationResult');
    const bar = $('#jobProgress');
    const state = $('#jobState');
    const message = $('#jobMessage');
    const error = $('#jobError');
    panel.hidden = false;
    state.textContent = job.status === 'succeeded' ? 'Ready' : job.status === 'failed' ? 'Failed' : job.status === 'queued' ? 'Queued' : 'Rendering';
    state.dataset.status = job.status;
    message.textContent = job.message || '';
    error.textContent = job.error || '';
    bar.value = Number(job.progress) || 0;
    bar.setAttribute('aria-valuenow', String(bar.value));
    if (job.status === 'succeeded' && job.hasResult) showVideo(job);
  }

  function showVideo(job) {
    const url = `${root}/${encodeURIComponent(job.id)}/result`;
    const player = $('#resultPlayer');
    player.src = url;
    player.hidden = false;
    player.load();
    const link = $('#downloadResult');
    link.href = url;
    link.download = `${(job.title || 'local-video').replace(/[^a-z0-9-_]+/gi, '-').replace(/^-|-$/g, '').slice(0, 64) || 'local-video'}.webm`;
    link.hidden = false;
    $('#resultTitle').textContent = job.title || 'Generated video';
  }

  async function submit(metadata) {
    const data = await jsonRequest(root, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metadata),
    });
    const job = data.generation;
    activeId = job.id;
    updatePanel(job);
    $('#resultPlayer').hidden = true;
    $('#downloadResult').hidden = true;
    if (pollTimer) clearInterval(pollTimer);
    pollingId = job.id;
    pollTimer = setInterval(() => refreshJob(job.id), 900);
    refreshHistory();
    return job;
  }

  async function setStatus(id, status, progress, message, error = '') {
    const data = await jsonRequest(`${root}/${encodeURIComponent(id)}/status`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, progress, message, error }),
    });
    updatePanel(data.generation);
    if (status === 'failed' || status === 'succeeded') stopPolling(id);
    if (status === 'failed' || status === 'succeeded') refreshHistory();
    return data.generation;
  }

  async function saveResult(id, blob) {
    const response = await fetch(`${root}/${encodeURIComponent(id)}/result`, {
      method: 'POST', headers: { 'Content-Type': 'video/webm' }, body: blob,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'The local server could not save this video.');
    updatePanel(data.generation);
    stopPolling(id);
    await refreshHistory();
    return data.generation;
  }

  function stopPolling(id) {
    if (id && pollingId !== id) return;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = 0;
    pollingId = '';
  }

  async function refreshJob(id) {
    try {
      const data = await jsonRequest(`${root}/${encodeURIComponent(id)}`);
      if (id !== pollingId) return;
      updatePanel(data.generation);
      if (data.generation.status === 'failed' || data.generation.status === 'succeeded') stopPolling(id);
    } catch { /* Keep the last visible status while the loopback server is briefly busy. */ }
  }

  async function openGeneration(id) {
    try {
      const data = await jsonRequest(`${root}/${encodeURIComponent(id)}`);
      activeId = id;
      updatePanel(data.generation);
      if (!data.generation.hasResult) {
        $('#resultPlayer').hidden = true;
        $('#downloadResult').hidden = true;
      }
      $('#generationResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      $('#historyMessage').textContent = error.message;
    }
  }

  async function refreshHistory() {
    const list = $('#generationHistory');
    const message = $('#historyMessage');
    if (!list) return;
    try {
      const data = await jsonRequest(root);
      list.replaceChildren();
      if (!data.generations.length) {
        message.textContent = 'Your finished videos will appear here.';
        return;
      }
      message.textContent = '';
      for (const job of data.generations) {
        const card = document.createElement('article');
        card.className = 'history-item';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'history-open';
        button.addEventListener('click', () => openGeneration(job.id));
        const thumb = document.createElement('span');
        thumb.className = `history-thumb ${job.mode === 'image' ? 'image' : 'text'}`;
        thumb.textContent = job.mode === 'image' ? 'â–§' : 'âœ³';
        const details = document.createElement('span');
        details.className = 'history-details';
        const title = document.createElement('strong');
        title.textContent = job.title || 'Untitled video';
        const meta = document.createElement('small');
        const date = new Date(job.createdAt);
        meta.textContent = `${job.mode === 'image' ? 'Image to Video' : 'Text to Video'} Â· ${date.toLocaleString()} Â· ${job.status}`;
        details.append(title, meta);
        button.append(thumb, details);
        card.append(button);
        if (job.hasResult) {
          const download = document.createElement('a');
          download.className = 'history-download';
          download.href = `${root}/${encodeURIComponent(job.id)}/result`;
          download.download = `${(job.title || 'local-video').replace(/[^a-z0-9-_]+/gi, '-').slice(0, 64)}.webm`;
          download.textContent = 'Download';
          card.append(download);
        }
        list.append(card);
      }
    } catch (error) {
      message.textContent = error.message;
    }
  }

  window.LocalStudioJobs = { submit, setStatus, saveResult, refreshHistory, openGeneration };
  document.addEventListener('DOMContentLoaded', refreshHistory);
})();
