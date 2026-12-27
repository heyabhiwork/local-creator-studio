(() => {
    const $ = s => document.querySelector(s);
    const canvas = $('#stage'), ctx = canvas.getContext('2d');
    const promptEl = $('#prompt'), scriptEl = $('#voiceScript'), shotsEl = $('#shots');
    const ratioEl = $('#ratio'), durationEl = $('#duration'), styleEl = $('#style'), fpsEl = $('#fps');
    const statusEl = $('#status'), voiceSelect = $('#voice'), voiceAudio = $('#voiceAudio');
    let storyboard = [], assistedScenes = null, recording = false, raf = 0, startedAt = performance.now(), voiceUrl = '', currentScene = -1, renderDurationMs = 0, scriptTouched = false;
    const GEMINI_VOICES=[['Zephyr','Bright'],['Puck','Upbeat'],['Charon','Informative'],['Kore','Firm'],['Fenrir','Excitable'],['Leda','Youthful'],['Orus','Firm'],['Aoede','Breezy'],['Callirrhoe','Easy-going'],['Autonoe','Bright'],['Enceladus','Breathy'],['Iapetus','Clear'],['Umbriel','Easy-going'],['Algieba','Smooth'],['Despina','Smooth'],['Erinome','Clear'],['Algenib','Gravelly'],['Rasalgethi','Informative'],['Laomedeia','Upbeat'],['Achernar','Soft'],['Alnilam','Firm'],['Schedar','Even'],['Gacrux','Mature'],['Pulcherrima','Forward'],['Achird','Friendly'],['Zubenelgenubi','Casual'],['Vindemiatrix','Gentle'],['Sadachbia','Lively'],['Sadaltager','Knowledgeable'],['Sulafat','Warm']];

    function status(message, cls='') { statusEl.textContent = message; statusEl.className = `status ${cls}`; }
    function updatePromptCount(){ $('#promptCount').textContent=`${promptEl.value.length.toLocaleString()} / 16,000`; }
    function hashText(text) { let n=0; for(const ch of text) n=(n*31+ch.charCodeAt(0))|0; return Math.abs(n); }
    function structuredParts(text) {
      const headers=[...text.matchAll(/^\s*PART\s+(\d+)\s*\([^\r\n]*\)\s*:\s*/gim)];
      if(headers.length<2)return [];
      return headers.map((match,i)=>{
        const start=match.index+match[0].length, end=i+1<headers.length?headers[i+1].index:text.length;
        const body=text.slice(start,end).trim();
        const visual=body.split(/\r?\n/).filter(line=>!/^\s*(?:Narrator(?:\s*\([^)]*\))?|Pinku|Chintu|Maa Chidiya)\s*:/i.test(line)).join(' ').replace(/\s+/g,' ').trim();
        return visual||body.replace(/\s+/g,' ');
      });
    }
    function extractStoryScript(text) {
      const speaker='(?:Narrator(?:\\s*\\([^)]*\\))?|Pinku|Chintu|Maa Chidiya)';
      const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(line=>new RegExp(`^${speaker}\\s*:`,'i').test(line));
      return lines.map(line=>line.replace(new RegExp(`^${speaker}\\s*:\\s*`,'i'),'')).filter(Boolean).join('\n');
    }
    function applyStructuredBriefDefaults() {
      const parts=structuredParts(promptEl.value);
      if(parts.length<2)return false;
      shotsEl.value=parts.length===4?'4':parts.length===1?'1':'3';
      if(parts.length===2)shotsEl.value='3';
      ratioEl.value='9:16'; durationEl.value=/\b40\s*seconds?\b|\b40\s*सेकंड/i.test(promptEl.value)?'40':(/\b45\s*seconds?\b/i.test(promptEl.value)?'45':'40');
      fpsEl.value=/\b30\s*fps\b/i.test(promptEl.value)?'30':'24';
      styleEl.value='cinematic';
      const [a,b]=ratioEl.value.split(':').map(Number);canvas.width=960;canvas.height=Math.round(960*b/a);canvas.style.aspectRatio=`${a}/${b}`;
      return true;
    }
    function splitPrompt(text, count) {
      const structured=structuredParts(text);
      if(structured.length>=2)return structured.slice(0,count);
      const clean = text.trim().replace(/\s+/g,' ');
      const parts = clean.split(/(?<=[.!?])\s+|\s*;\s*/).filter(Boolean);
      const scenes = parts.filter(part=>!(/^(create|make|use|add|include|generate)\b/i.test(part)&&/(animation|video|voice[- ]?over|visual style|cartoon|resolution|aspect ratio|\b\d+\s*(second|minute|fps))/i.test(part)));
      if(scenes.length >= count) return scenes.slice(0,count);
      const add = ['The camera reveals more of the setting.','The main subject moves through the scene.','A close detail brings the moment to life.','The scene settles into a calm final frame.'];
      const seed = scenes.join(' ') || clean;
      return Array.from({length:count},(_,i)=>scenes[i] || `${add[i%add.length]} ${seed}`);
    }
    function titleFrom(text) { const first=text.split(/(?<=[.!?।])\s|[\r\n]/)[0]||text;return first.replace(/\b(cinematic|dreamy|beautiful|detailed|style|shot|camera|slowly|quickly)\b/gi,'').trim().replace(/[.!?,;:]+$/,'').slice(0,58) || 'A story takes shape'; }
    function makeStoryboard(sceneTexts=assistedScenes) {
      const count=Number(shotsEl.value), localParts=structuredParts(promptEl.value), pieces=Array.isArray(sceneTexts)&&sceneTexts.length===count?sceneTexts:(localParts.length>=2&&localParts.length===count?localParts:splitPrompt(promptEl.value,count));
      const roles=count===1?['ONE CONTINUOUS SHOT']:count===3?['ESTABLISHING SHOT','ACTION SHOT','CLOSING SHOT']:['OPENING SHOT','BUILDING ACTION','DETAIL SHOT','FINAL SHOT'];
      storyboard=pieces.map((text,i)=>({text,title:titleFrom(text),role:roles[i]||`SHOT ${i+1}`}));
      $('#shotline').innerHTML=storyboard.map((s,i)=>`<div class="shot">${frameThumbnail(i,s)}<b>${i+1} · ${s.role}</b><span>${escapeHtml(s.title)}</span></div>`).join('');
      $('#timeline').innerHTML=storyboard.map((_,i)=>`<span class="segment ${i===0?'active':''}"></span>`).join('');
      currentScene=-1; startedAt=performance.now(); draw(startedAt);
    }
    function escapeHtml(s){return s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
    function frameThumbnail(index,scene){const colors=palette(),subject=(promptEl.value+' '+scene.text+' '+scriptEl.value).toLowerCase(),x=[39,74,111,144][index%4],detail=/detail|close/.test((scene.role+' '+scene.text).toLowerCase()),scale=detail?1.18:index===0?.82:1;let figure;if(/rabbit|hare|bunny/.test(subject))figure=`<ellipse cx="${x}" cy="67" rx="15" ry="11" fill="#efe3cf"/><circle cx="${x+12}" cy="52" r="10" fill="#efe3cf"/><ellipse cx="${x+7}" cy="35" rx="4" ry="13" fill="#e99aa0"/><ellipse cx="${x+17}" cy="35" rx="4" ry="13" fill="#e99aa0"/><circle cx="${x+16}" cy="50" r="1.5" fill="#493a37"/>`;else if(/fox/.test(subject))figure=`<ellipse cx="${x}" cy="64" rx="18" ry="11" fill="#e98a48"/><circle cx="${x+14}" cy="51" r="10" fill="#e98a48"/><path d="M${x+7} 45l2-14 9 11 9-10 1 15" fill="#c96836"/><circle cx="${x+18}" cy="49" r="1.5" fill="#302824"/>`;else if(/bird|parrot|eagle|owl|chick|hen|peacock/.test(subject))figure=`<ellipse cx="${x}" cy="58" rx="18" ry="12" fill="#f5c96b"/><path d="M${x+13} 55l13 4-13 5" fill="#e78955"/><path d="M${x-3} 55q-15-16-2-19q10 2 5 17" fill="#d9964c"/><circle cx="${x+8}" cy="53" r="1.5" fill="#26323a"/>`;else if(/dinosaur|dino|t-rex/.test(subject))figure=`<ellipse cx="${x}" cy="62" rx="20" ry="13" fill="#7faf69"/><circle cx="${x+17}" cy="47" r="9" fill="#7faf69"/><path d="M${x-15} 62q-18-5-23 5l24 0m14-20l5-9 5 9m-15 27l-2 10m16-10l3 10" stroke="#648b54" stroke-width="4" fill="none"/>`;else figure=`<circle cx="${x}" cy="46" r="10" fill="#f0c29a"/><rect x="${x-10}" y="55" width="20" height="24" rx="7" fill="#547e78"/><path d="M${x-5} 78l-4 10m14-10l4 10" stroke="#334958" stroke-width="4"/>`;const dx=Math.round((1-scale)*x),dy=Math.round((1-scale)*50);return `<svg class="shot-art" viewBox="0 0 180 96" role="img" aria-label="Frame ${index+1}: ${escapeHtml(scene.title)}" preserveAspectRatio="xMidYMid slice"><rect width="180" height="96" fill="${colors[0]}"/><circle cx="148" cy="20" r="9" fill="${colors[3]}" opacity=".85"/><path d="M0 62Q40 38 86 58T180 48V96H0Z" fill="${colors[1]}"/><path d="M0 78Q50 56 94 74T180 68V96H0Z" fill="${colors[2]}"/><g transform="translate(${dx} ${dy}) scale(${scale})">${figure}</g></svg>`;}
    function palette() {
      const p=promptEl.value.split(/\bAvoid\s*:/i)[0].toLowerCase(), style=styleEl.value;
      if(/space|planet|rocket|star|galaxy/.test(p)) return ['#111e39','#424879','#d08d72','#ffe0a5'];
      if(/ocean|sea|lake|boat|coast/.test(p)) return ['#8db9b2','#467c83','#244b62','#f2d5a4'];
      if(/city|street|building|neon/.test(p)) return ['#212838','#54536d','#b96763','#f0be77'];
      if(/forest|fox|tree|wood|wild|jungle/.test(p)) return /night|moon|midnight|firefl/.test(p)?['#173a35','#2d604e','#526747','#ffe29a']:['#b5d2b2','#72956d','#788d60','#f5db94'];
      if(/desert|sand|sunset/.test(p)) return ['#d68d68','#ecbb83','#925f53','#f6dcab'];
      if(style==='paper') return ['#9ab9aa','#5f8878','#bc775b','#f4d8a4'];
      if(style==='anime') return ['#8396c3','#4f648d','#da8170','#ffdc98'];
      if(style==='minimal') return ['#dce0d8','#9aa79d','#627c73','#d38b6b'];
      return ['#728e89','#435f68','#ad705b','#edc687'];
    }
    function drawFox(x,y,size,now){const step=Math.sin(now/115)*.09,bob=Math.abs(Math.sin(now/230))*.035;ctx.save();ctx.translate(x,y+bob*size);ctx.scale(size,size);ctx.lineCap='round';ctx.lineJoin='round';ctx.fillStyle='#d9783c';ctx.beginPath();ctx.moveTo(-.25,.02);ctx.bezierCurveTo(-.72,-.15,-.76,.35,-.38,.27);ctx.quadraticCurveTo(-.12,.17,-.08,.12);ctx.fill();ctx.fillStyle='#fff0d1';ctx.beginPath();ctx.moveTo(-.68,.17);ctx.quadraticCurveTo(-.51,.07,-.36,.2);ctx.quadraticCurveTo(-.5,.31,-.68,.17);ctx.fill();ctx.fillStyle='#c96836';ctx.fillRect(-.24,.2+step,.08,.3);ctx.fillRect(.12,.2-step,.08,.3);ctx.fillStyle='#e98a48';ctx.beginPath();ctx.ellipse(-.03,.02,.35,.22,0,0,Math.PI*2);ctx.fill();ctx.beginPath();ctx.arc(.27,-.15,.21,0,Math.PI*2);ctx.fill();ctx.fillStyle='#c96836';ctx.beginPath();ctx.moveTo(.12,-.27);ctx.lineTo(.14,-.52);ctx.lineTo(.29,-.33);ctx.fill();ctx.beginPath();ctx.moveTo(.3,-.33);ctx.lineTo(.43,-.49);ctx.lineTo(.44,-.23);ctx.fill();ctx.fillStyle='#fff0d1';ctx.beginPath();ctx.ellipse(.42,-.1,.13,.075,.12,0,Math.PI*2);ctx.fill();ctx.fillStyle='#302824';ctx.beginPath();ctx.arc(.31,-.19,.025,0,Math.PI*2);ctx.arc(.52,-.1,.022,0,Math.PI*2);ctx.fill();ctx.restore();}
    function drawRabbit(x,y,size,now){const hop=Math.abs(Math.sin(now/420))*.028,ear=Math.sin(now/270)*.055;ctx.save();ctx.translate(x,y-hop*size);ctx.scale(size,size);ctx.lineCap='round';ctx.lineJoin='round';ctx.fillStyle='#c9a47f';ctx.beginPath();ctx.ellipse(-.05,.08,.29,.25,0,0,Math.PI*2);ctx.fill();ctx.beginPath();ctx.arc(.16,-.19,.22,0,Math.PI*2);ctx.fill();ctx.save();ctx.translate(.04,-.34);ctx.rotate(-.1+ear);ctx.fillStyle='#c9a47f';ctx.beginPath();ctx.ellipse(-.04,-.2,.075,.26,-.12,0,Math.PI*2);ctx.ellipse(.16,-.2,.075,.26,.1,0,Math.PI*2);ctx.fill();ctx.fillStyle='#b97874';ctx.beginPath();ctx.ellipse(-.04,-.2,.032,.18,-.12,0,Math.PI*2);ctx.ellipse(.16,-.2,.032,.18,.1,0,Math.PI*2);ctx.fill();ctx.restore();ctx.fillStyle='#ead9c7';ctx.beginPath();ctx.ellipse(.32,-.11,.12,.08,0,0,Math.PI*2);ctx.fill();ctx.fillStyle='#4b382e';ctx.beginPath();ctx.arc(.23,-.23,.025,0,Math.PI*2);ctx.fill();ctx.fillStyle='#d77b78';ctx.beginPath();ctx.arc(.4,-.12,.025,0,Math.PI*2);ctx.fill();ctx.fillStyle='#a98269';ctx.beginPath();ctx.arc(-.32,.03,.08,0,Math.PI*2);ctx.fill();ctx.fillStyle='#bd413b';ctx.beginPath();ctx.moveTo(-.12,.01);ctx.lineTo(.17,.03);ctx.lineTo(.1,.12);ctx.lineTo(-.14,.1);ctx.closePath();ctx.fill();ctx.beginPath();ctx.moveTo(.07,.09);ctx.lineTo(.17,.27);ctx.lineTo(.08,.19);ctx.fill();ctx.strokeStyle='#74665c';ctx.lineWidth=.05;ctx.beginPath();ctx.moveTo(-.14,.28);ctx.lineTo(-.18,.43);ctx.moveTo(.14,.28);ctx.lineTo(.18,.43);ctx.stroke();ctx.restore();}
    function drawBird(x,y,size,now,adult=false){const flap=Math.sin(now/260)*.16,body=adult?'#946247':'#f3c368',wing=adult?'#704c3a':'#d9964c',chest=adult?'#d77b50':'#f6dfaa';ctx.save();ctx.translate(x,y);ctx.scale(size,size);ctx.fillStyle=body;ctx.beginPath();ctx.ellipse(0,0,.34,.24,0,0,Math.PI*2);ctx.fill();ctx.fillStyle=chest;ctx.beginPath();ctx.ellipse(.13,.07,.18,.15,0,0,Math.PI*2);ctx.fill();ctx.save();ctx.translate(-.05,-.04);ctx.rotate(flap);ctx.fillStyle=wing;ctx.beginPath();ctx.ellipse(-.03,-.12,.23,.12,-.3,0,Math.PI*2);ctx.fill();ctx.restore();ctx.fillStyle='#e78955';ctx.beginPath();ctx.moveTo(.28,-.02);ctx.lineTo(.52,.04);ctx.lineTo(.28,.1);ctx.fill();ctx.fillStyle='#26323a';ctx.beginPath();ctx.arc(.2,-.09,.035,0,Math.PI*2);ctx.fill();ctx.strokeStyle='#8b593b';ctx.lineWidth=.035;ctx.beginPath();ctx.moveTo(-.1,.22);ctx.lineTo(-.12,.37);ctx.moveTo(.08,.22);ctx.lineTo(.1,.37);ctx.stroke();ctx.restore();}
    function drawDinosaur(x,y,size,now){const step=Math.sin(now/135)*.12;ctx.save();ctx.translate(x,y);ctx.scale(size,size);ctx.fillStyle='#7faf69';ctx.beginPath();ctx.ellipse(-.05,.04,.42,.27,0,0,Math.PI*2);ctx.fill();ctx.beginPath();ctx.moveTo(-.38,.03);ctx.quadraticCurveTo(-.82,-.04,-.88,.22);ctx.lineTo(-.36,.16);ctx.fill();ctx.beginPath();ctx.ellipse(.2,-.2,.12,.3,-.25,0,Math.PI*2);ctx.fill();ctx.beginPath();ctx.ellipse(.33,-.41,.2,.14,0,0,Math.PI*2);ctx.fill();ctx.fillStyle='#db9a6c';ctx.beginPath();ctx.moveTo(.49,-.4);ctx.lineTo(.61,-.35);ctx.lineTo(.48,-.31);ctx.fill();ctx.fillStyle='#26332a';ctx.beginPath();ctx.arc(.37,-.45,.025,0,Math.PI*2);ctx.fill();ctx.fillStyle='#6b965a';for(let i=0;i<5;i++){ctx.beginPath();ctx.moveTo(-.35+i*.16,-.19);ctx.lineTo(-.28+i*.16,-.35);ctx.lineTo(-.18+i*.16,-.18);ctx.fill();}ctx.strokeStyle='#648b54';ctx.lineWidth=.08;ctx.beginPath();ctx.moveTo(-.18,.22);ctx.lineTo(-.2+step,.46);ctx.moveTo(.16,.22);ctx.lineTo(.16-step,.46);ctx.stroke();ctx.restore();}
    function drawCharacter(x,y,size,now){const swing=Math.sin(now/130)*.13;ctx.save();ctx.translate(x,y);ctx.scale(size,size);ctx.lineCap='round';ctx.strokeStyle='#334958';ctx.lineWidth=.09;ctx.beginPath();ctx.moveTo(-.08,.18);ctx.lineTo(-.12+swing,.48);ctx.moveTo(.08,.18);ctx.lineTo(.13-swing,.48);ctx.moveTo(-.12,-.02);ctx.lineTo(-.28-swing,.16);ctx.moveTo(.12,-.02);ctx.lineTo(.28+swing,.13);ctx.stroke();ctx.fillStyle='#547e78';ctx.beginPath();ctx.roundRect(-.18,-.12,.36,.38,.12);ctx.fill();ctx.fillStyle='#f0c29a';ctx.beginPath();ctx.arc(0,-.27,.17,0,Math.PI*2);ctx.fill();ctx.fillStyle='#493931';ctx.beginPath();ctx.arc(-.06,-.29,.018,0,Math.PI*2);ctx.arc(.06,-.29,.018,0,Math.PI*2);ctx.fill();ctx.restore();}
    function draw(now) {
      const {width:W,height:H}=canvas, p=palette(), count=Math.max(1,storyboard.length);
      const total=recording&&renderDurationMs?renderDurationMs:Number(durationEl.value)*1000, elapsed=recording?now-startedAt:((now-startedAt)%total), overall=Math.min(.999,elapsed/total);
      const index=Math.min(count-1,Math.floor(overall*count)), local=(overall*count)%1, phase=(1-Math.cos(local*Math.PI*2))/2;
      const scene=storyboard[index]||{title:'A story takes shape',role:'PREVIEW',text:promptEl.value};
      const seed=hashText(promptEl.value), motion=$('#motion').value, zoom=motion==='push'?1+overall*.06:motion==='pull'?1.06-overall*.06:1, pan=motion==='pan-left'?overall*W*.035:motion==='pan-right'?-overall*W*.035:motion==='drift'?Math.sin(overall*Math.PI*2)*W*.018:0;
      const grad=ctx.createLinearGradient(0,0,0,H);grad.addColorStop(0,p[0]);grad.addColorStop(.64,p[1]);grad.addColorStop(1,p[2]);ctx.fillStyle=grad;ctx.fillRect(0,0,W,H);
      ctx.save();ctx.translate(W/2+pan,H/2);ctx.scale(zoom,zoom);ctx.translate(-W/2,-H/2);
      // Keep night fireflies separate from daytime sunlight so a sunny forest stays bright.
      const visualText=promptEl.value.split(/\bAvoid\s*:/i)[0].toLowerCase(),isNight=/night|moonlit|midnight|firefl/.test(visualText);
      if(isNight){for(let i=0;i<28;i++){const x=(seed*17+i*113)%W,y=(seed*7+i*67)%(H*.58),twinkle=.45+((Math.sin(now/700+i)+1)/2)*.45;ctx.globalAlpha=twinkle;ctx.fillStyle=p[3];ctx.beginPath();ctx.arc(x,y,(i%5===0?2.4:1.2),0,Math.PI*2);ctx.fill();}ctx.globalAlpha=1;}
      else {ctx.globalAlpha=.82;ctx.fillStyle=p[3];ctx.beginPath();ctx.arc(W*.82,H*.16,Math.min(W,H)*.045,0,Math.PI*2);ctx.fill();ctx.globalAlpha=.12;ctx.beginPath();ctx.arc(W*.82,H*.16,Math.min(W,H)*.11,0,Math.PI*2);ctx.fill();ctx.globalAlpha=1;}
      // Layered hills, moving gently across the camera.
      const drift=Math.sin(now/1400)*W*.018;
      ctx.fillStyle=p[1];ctx.beginPath();ctx.moveTo(0,H*.67);for(let x=0;x<=W+60;x+=60)ctx.lineTo(x,H*.48+Math.sin((x+seed%100)/105)*H*.07);ctx.lineTo(W,H);ctx.lineTo(0,H);ctx.fill();
      ctx.fillStyle=p[2];ctx.beginPath();ctx.moveTo(0,H*.82);for(let x=0;x<=W+70;x+=70)ctx.lineTo(x+drift,H*.68+Math.cos((x+seed%180)/125)*H*.055);ctx.lineTo(W,H);ctx.lineTo(0,H);ctx.fill();
      const roleText=(scene.role+' '+scene.text).toLowerCase(),subjectText=(promptEl.value.split(/\bAvoid\s*:/i)[0]+' '+scene.text+' '+scriptEl.value).toLowerCase(),travel=/action|building/.test(roleText)?.025:.012,size=Math.min(W,H)*.42,cx=W*(.43+Math.sin(now/1800+index)*travel),cy=H*.62+Math.sin(now/1400+index)*H*.004;
      // A restrained ground shadow anchors the characters; avoid the oversized glowing orb that obscured them.
      ctx.fillStyle='#10151033';ctx.beginPath();ctx.ellipse(cx,cy+size*.39,size*.34,size*.045,0,0,Math.PI*2);ctx.fill();
      if(/fox/.test(subjectText))drawFox(cx,cy,size,now);
      else if(/dinosaur|dino|t-rex|tyrannosaurus/.test(subjectText))drawDinosaur(cx,cy,size,now);
      else if(/rabbit|hare|bunny|खरगोश/.test(subjectText)){const hasBird=/bird|sparrow|chick|पक्षी|चिड़िया|गौरैया/.test(subjectText);drawRabbit(cx,cy,size,now);if(hasBird){if(index===0)drawBird(W*.68,H*.68,size*.32,now);else if(index===1)drawBird(cx+size*.38,cy-size*.3,size*.26,now);else{drawBird(W*.61,H*.68,size*.3,now);drawBird(W*.78,H*.47,size*.34,now,true);}}}
      else if(/bird|parrot|eagle|owl|chick|hen|peacock|पक्षी|चिड़िया|तोता/.test(subjectText))drawBird(cx,cy,size,now);
      else drawCharacter(cx,cy,size,now);
      // Foreground trees add depth to woodland prompts and drift with the camera.
      if(/forest|woods|woodland|tree|jungle/.test(subjectText)){for(let i=0;i<7;i++){const x=((i*171+seed%90+drift+W*2)%W),h=H*(.23+(i%3)*.055),base=H*.98;ctx.fillStyle=i%2?'#173d34':'#214d3d';ctx.beginPath();ctx.moveTo(x,base);ctx.lineTo(x+18,base-h*.55);ctx.lineTo(x+36,base);ctx.fill();ctx.fillRect(x+15,base-8,6,10);}ctx.strokeStyle='#81c9c6';ctx.lineWidth=Math.max(3,W*.009);ctx.globalAlpha=.55;ctx.beginPath();ctx.moveTo(0,H*.88);ctx.bezierCurveTo(W*.28,H*.82,W*.5,H*.96,W,H*.86);ctx.stroke();ctx.globalAlpha=1;for(let i=0;i<9;i++){const x=i*W/9+W/18,y=H*(.83+(i%2)*.07);ctx.fillStyle=['#f4c9d0','#f5d77e','#e9edf0'][i%3];ctx.beginPath();ctx.arc(x,y,Math.max(3,W*.007),0,Math.PI*2);ctx.fill();}}
      if(/दयालु बनो/.test(scriptEl.value)&&index===count-1&&local>.82){const fade=Math.min(1,(local-.82)/.1),card=ctx.createLinearGradient(0,0,W,H);card.addColorStop(0,'#ffe5c7');card.addColorStop(.34,'#f6cbd5');card.addColorStop(.68,'#c7dced');card.addColorStop(1,'#c9e2c7');ctx.globalAlpha=fade;ctx.fillStyle=card;ctx.fillRect(0,0,W,H);ctx.fillStyle='#3b4a42';ctx.textAlign='center';ctx.textBaseline='middle';ctx.font=`700 ${Math.round(Math.min(W,H)*.07)}px system-ui, "Noto Sans Devanagari", sans-serif`;ctx.fillText('दयालु बनो, मदद करो',W/2,H/2, W*.88);ctx.globalAlpha=1;}
      ctx.restore();
      // Safe-area framing differs by destination ratio.
      const bar=H*.1;ctx.fillStyle='#11191422';ctx.fillRect(0,0,W,bar);ctx.fillRect(0,H-bar,W,bar);
      if(index!==currentScene){currentScene=index;updateOverlay(index);}
      document.querySelectorAll('.segment').forEach((el,i)=>el.classList.toggle('active',i===index));
    }
    function updateOverlay(index) { const s=storyboard[index]||{title:'A story takes shape',role:'PREVIEW',text:promptEl.value};$('#chapter').textContent=`SCENE ${index+1} · ${s.role}`;$('#sceneTitle').textContent=s.title;const lines=scriptEl.value.trim().split(/\r?\n+/).map(line=>line.trim()).filter(Boolean),sentences=lines.length>storyboard.length?lines:scriptEl.value.trim().split(/(?<=[.!?।])\s+/).filter(Boolean),perScene=Math.max(1,Math.ceil(sentences.length/Math.max(1,storyboard.length)));$('#caption').textContent=sentences.slice(index*perScene,(index+1)*perScene).join(' ')||'Narration preview'; }
    function animate(now){if(recording||!$('#textMode').hidden)draw(now);raf=requestAnimationFrame(animate);}
    function polishPrompt(){const text=promptEl.value.trim().replace(/\s+/g,' ');if(!text)return;const extras=' One clear subject action, a deliberate camera move, consistent lighting and a composed final frame.';if(!/camera|pan|zoom|push|pull|tracking/i.test(text))promptEl.value=text+extras;else promptEl.value=text;makeStoryboard();status('Prompt polished with a camera/action cue. Edit it freely before generating.','ok');}
    function draftScript(){const story=extractStoryScript(promptEl.value),clean=promptEl.value.trim().replace(/\b(camera|shot|aspect ratio|cinematic|paper-cut|anime inspired)\b/gi,'').replace(/\s+/g,' ').replace(/[.!?]+$/,'');scriptEl.value=story|| (clean?`${clean}.`:'');scriptTouched=true;updateOverlay(currentScene);status(story?'Hindi dialogue and narration copied from the story prompt. Adjust the wording before generation.':'Narration draft created from the scene prompt. Adjust the wording before generation.','ok');}
    async function generateWithGemini(){const button=$('#geminiAssist');assistedScenes=null;button.disabled=true;button.textContent='Drafting with Gemini…';makeStoryboard();try{const data=await StudioGemini.draft({prompt:promptEl.value,shots:Number(shotsEl.value),style:styleEl.value,duration:Number(durationEl.value),fps:Number(fpsEl.value)});assistedScenes=data.scenes;makeStoryboard(assistedScenes);scriptEl.value=data.narration;scriptTouched=true;updateOverlay(0);status('Gemini drafted scenes and narration. Review them before generating.','ok');}catch(error){status(error.message,'error');}finally{button.disabled=false;button.textContent='Draft scenes + voice-over with Gemini';}}
    function populateVoices(){
      const group=document.createElement('optgroup');
      group.label='Gemini voices';
      for(const [name,tone] of GEMINI_VOICES) group.append(new Option(name+' · '+tone,'gemini:'+name));
      voiceSelect.replaceChildren(group);
    }
    async function getNarration(){
      const text=scriptEl.value.trim();
      if(!text)return null;
      return StudioGemini.speech(text,voiceSelect.value,$('#pace').value);
    }
    async function previewVoice(){try{if(!scriptEl.value.trim())throw new Error('Add a narration script before previewing the voice.');status('Generating preview with Gemini…');const blob=await getNarration();if(voiceUrl)URL.revokeObjectURL(voiceUrl);voiceUrl=URL.createObjectURL(blob);voiceAudio.src=voiceUrl;await voiceAudio.play();status('Playing Gemini voice preview.','ok');}catch(e){status(e.message,'error');}}
    function setCanvasRatio(){const [a,b]=ratioEl.value.split(':').map(Number),shortSide=Number($('#resolution').value);if(a>=b){canvas.height=shortSide;canvas.width=Math.round(shortSide*a/b);}else{canvas.width=shortSide;canvas.height=Math.round(shortSide*b/a);}canvas.style.aspectRatio=`${a}/${b}`;makeStoryboard();}
    async function generate(){
      if(recording)return;
      if(!promptEl.value.trim()){status('Enter a prompt before generating.','error');return;}
      if(!canvas.captureStream || !window.MediaRecorder){status('Use Chrome or Edge to record a video.','error');return;}
      let job=null, progressTimer=0, tracks=[], recorder, narration;
      recording=true;document.querySelector('#textMode .panel').inert=true;$('#generate').disabled=true;$('#generate').textContent='Starting local render…';$('#renderState').textContent='QUEUED';makeStoryboard();cancelAnimationFrame(raf);
      try{
        if(scriptEl.value.trim())narration=LocalStudioJobs.narrationTrack();
        job=await window.LocalStudioJobs.submit({mode:'text',title:titleFrom(promptEl.value),prompt:promptEl.value,settings:{duration:Number(durationEl.value),aspectRatio:ratioEl.value,resolution:Number($('#resolution').value),motion:$('#motion').value,fps:Number(fpsEl.value),style:styleEl.value,shots:Number(shotsEl.value),audio:!!scriptEl.value.trim()}});
        await window.LocalStudioJobs.setStatus(job.id,'processing',8,'Preparing the local scene renderer.');
        const audioBlob=await getNarration();
        const speechDuration=audioBlob ? await narration.load(audioBlob) : 0;
        const canvasStream=canvas.captureStream(Number(fpsEl.value));
        tracks=[...canvasStream.getVideoTracks()];
        if(audioBlob)tracks.push(narration.track);
        const stream=new MediaStream(tracks);const mime=MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')?'video/webm;codecs=vp9,opus':'video/webm';recorder=new MediaRecorder(stream,{mimeType:mime});const chunks=[];
        recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};const done=new Promise((resolve,reject)=>{recorder.onstop=resolve;recorder.onerror=e=>reject(e.error||new Error('The browser could not finish this video.'));});
        const durationMs=Number(durationEl.value)*1000, duration=Math.max(durationMs,audioBlob?speechDuration*1000+250:durationMs);renderDurationMs=duration;startedAt=performance.now();$('#renderState').textContent=audioBlob?'RENDERING VIDEO + VOICE':'RENDERING VIDEO';$('#generate').textContent='Rendering…';
        await window.LocalStudioJobs.setStatus(job.id,'processing',15,'Rendering prompt-based motion graphics locally.');
        raf=requestAnimationFrame(animate);recorder.start(200);narration?.start();
        const renderStarted=performance.now();progressTimer=setInterval(()=>{const pct=Math.min(90,15+Math.round(75*(performance.now()-renderStarted)/duration));window.LocalStudioJobs.setStatus(job.id,'processing',pct,'Rendering your animated scenes locally.').catch(()=>{});},900);
        await Promise.race([done,new Promise(resolve=>setTimeout(resolve,duration))]);if(audioBlob)voiceAudio.pause();recording=false;cancelAnimationFrame(raf);if(recorder.state!=='inactive')recorder.stop();await done;tracks.forEach(track=>track.stop());tracks=[];
        const out=new Blob(chunks,{type:'video/webm'});if(!out.size)throw new Error('The video was empty. Please try again.');
        await window.LocalStudioJobs.saveResult(job.id,out);
        $('#renderState').textContent='VIDEO READY';status(`Finished ${Math.ceil(duration/1000)}s ${audioBlob?'narrated':'silent'} clip. Play or download it below.`,'ok');draw(performance.now());
      }catch(e){recording=false;$('#renderState').textContent='GENERATION FAILED';status(e.message,'error');draw(performance.now());if(job)window.LocalStudioJobs.setStatus(job.id,'failed',0,'The local renderer could not finish this video.',e.message).catch(()=>{});}
      finally{document.querySelector('#textMode .panel').inert=false;narration?.close();if(recorder?.state==='recording')recorder.stop();cancelAnimationFrame(raf);voiceAudio.pause();if(progressTimer)clearInterval(progressTimer);tracks.forEach(track=>track.stop());$('#generate').disabled=false;$('#generate').textContent='Generate video';raf=requestAnimationFrame(animate);}
    }
    $('#polish').addEventListener('click',polishPrompt);$('#draftVoice').addEventListener('click',draftScript);$('#previewVoice').addEventListener('click',previewVoice);$('#generate').addEventListener('click',generate);
    promptEl.addEventListener('input',()=>{updatePromptCount();assistedScenes=null;const structured=applyStructuredBriefDefaults();makeStoryboard();if(structured&&!scriptTouched){const supplied=extractStoryScript(promptEl.value);if(supplied){scriptEl.value=supplied;updateOverlay(0);}}if(structured)status('Detected timed PART sections; set to four scenes, vertical 9:16, 40 seconds, and 24 fps.','ok');});shotsEl.addEventListener('change',()=>{assistedScenes=null;makeStoryboard();});styleEl.addEventListener('change',makeStoryboard);ratioEl.addEventListener('change',setCanvasRatio);$('#resolution').addEventListener('change',setCanvasRatio);$('#motion').addEventListener('change',makeStoryboard);durationEl.addEventListener('change',makeStoryboard);fpsEl.addEventListener('change',makeStoryboard);scriptEl.addEventListener('input',()=>{scriptTouched=true;updateOverlay(currentScene);});$('#pace').addEventListener('input',()=>$('#paceOut').value=$('#pace').value);
    $('#geminiAssist').addEventListener('click',generateWithGemini);
    $('#refreshHistory').addEventListener('click',()=>window.LocalStudioJobs.refreshHistory());
    updatePromptCount();setCanvasRatio();populateVoices();raf=requestAnimationFrame(animate);
  })();
