// Video data stays in this browser. Only completed recordings are persisted.
(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  let activeId = '', playing = '', version = 0;
  const pending = new Map(), temporary = new Map(), links = [];

  function transact(mode, operation) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('local-creator-studio-pages', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('videos', {keyPath:'id'});
      };
      request.onerror = request.onblocked = () => reject(new Error('Storage unavailable'));
      request.onsuccess = () => {
        const db = request.result;
        try {
          const tx = db.transaction('videos', mode);
          const action = operation(tx.objectStore('videos'));
          tx.oncomplete = () => resolve(action.result);
          tx.onabort = () => reject(tx.error);
        } catch (error) { reject(error); }
        finally { db.close(); }
      };
    });
  }

  function resetPlayer() {
    const player = $('#resultPlayer');
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.hidden = true;
    $('#downloadResult').hidden = true;
    if (playing) URL.revokeObjectURL(playing);
    playing = '';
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
    if (playing) URL.revokeObjectURL(playing);
    const url = playing = URL.createObjectURL(job.blob);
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


  async function submit({mode,title}) {
    const job={id:crypto.randomUUID(),mode,title:title||'Image story',
      createdAt:new Date().toISOString(),status:'queued',progress:0,message:'Preparing video…'};
    pending.set(job.id,job);
    activeId=job.id;
    resetPlayer();
    $('#resultTitle').textContent=job.title;
    updatePanel(job);
    return job;
  }

  async function setStatus(id,status,progress,message,error='') {
    const job=pending.get(id);
    if (!job) return;
    Object.assign(job,{status,progress,message,error});
    if(status==='failed') pending.delete(id);
    updatePanel(job);
  }

  async function saveResult(id,blob) {
    const job=pending.get(id);
    pending.delete(id);
    Object.assign(job,{blob,hasResult:true,status:'succeeded',progress:100,
      message:'Ready to play or download.'});
    try { await transact('readwrite',store=>store.put(job)); }
    catch {
      job.message='Browser storage unavailable or full. Download now before closing this tab.';
      temporary.set(id,job);
    }
    activeId=id;
    updatePanel(job);
    await refreshHistory();
  }

  function openGeneration(job) {
    activeId=job.id;
    updatePanel(job);
    $('#generationResult').scrollIntoView({block:'start'});
  }

  async function refreshHistory() {
    const list=$('#generationHistory'), message=$('#historyMessage');
    const current=++version;
    let saved=[], warning='';
    try { saved=await transact('readonly',store=>store.getAll()); }
    catch { warning='History unavailable. Download your work before leaving this tab.'; }
    if(current!==version) return;
    const jobs=[...temporary.values(),...saved].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
    links.splice(0).forEach(url=>URL.revokeObjectURL(url));
    list.replaceChildren();
    message.textContent=warning || (jobs.length ? 'Saved on this device. Download a copy before clearing browser data.' : 'Finished videos will appear here.');
      for (const job of jobs) {
        const card = document.createElement('article');
        card.className = 'history-item';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'history-open';
        button.addEventListener('click', () => openGeneration(job));
        const thumb = document.createElement('span');
        thumb.className = `history-thumb ${job.mode === 'image' ? 'image' : 'text'}`;
        thumb.textContent = job.mode === 'image' ? '▧' : '✳';
        const details = document.createElement('span');
        details.className = 'history-details';
        const title = document.createElement('strong');
        title.textContent = job.title || 'Untitled video';
        const meta = document.createElement('small');
        const date = new Date(job.createdAt);
        meta.textContent = `${job.mode === 'image' ? 'Image to Video' : 'Text to Video'} · ${date.toLocaleString()} · ${job.status}`;
        details.append(title, meta);
        button.append(thumb, details);
        card.append(button);
        if (job.blob) {
          const download = document.createElement('a');
          download.className = 'history-download';
          download.href = URL.createObjectURL(job.blob);
          links.push(download.href);
          download.download = `${(job.title || 'local-video').replace(/[^a-z0-9-_]+/gi, '-').slice(0, 64)}.webm`;
          download.textContent = 'Download';
          card.append(download);
        }
        const remove = document.createElement('button');
        remove.className='mutebtn';
        remove.textContent='Delete';
        remove.onclick=async () => {
          if (!confirm('Delete this video from browser history?')) return;
          try {
            if (temporary.has(job.id)) temporary.delete(job.id);
            else await transact('readwrite', store=>store.delete(job.id));
            if (activeId===job.id) {
              resetPlayer();
              $('#generationResult').hidden=true;
            }
            await refreshHistory();
          } catch { message.textContent='Could not delete this recording. Try again.'; }
        };
        card.append(remove);
        list.append(card);
      }
  }

  // Keep recording a live audio track through the end of longer video scenes.
  function narrationTrack() {
    const context = new AudioContext();
    const ready = context.resume();
    const destination = context.createMediaStreamDestination();
    const source = context.createBufferSource();
    source.connect(destination);
    return {
      track: destination.stream.getAudioTracks()[0],
      async load(blob) {
        await ready;
        source.buffer = await context.decodeAudioData(await blob.arrayBuffer());
        return source.buffer.duration;
      },
      start() { source.start(); },
      close() { destination.stream.getTracks().forEach(t => t.stop()); context.close(); }
    };
  }
  window.LocalStudioJobs = { narrationTrack, submit, setStatus, saveResult, refreshHistory, openGeneration };
  document.addEventListener('DOMContentLoaded',refreshHistory);
})();