(() => {
    const nav = document.querySelector('.mode-switch');
    const wave = document.querySelector('#waveform');
    for (let i=0; i<26; i++) {
      const line = document.createElementNS(wave.namespaceURI,'path');
      line.style.animationDelay = (-i*.24)+'s';
      let d = '';
      for(let x=0; x<=540; x+=2){
        const t=x/540, a=Math.sin(Math.PI*t)**2;
        const y=44+a*(9+25*Math.exp(-((t-.56)**2)/.018))*Math.sin(24*t+i*.17+2*Math.sin(t*7));
        d+=(x?'L':'M')+x+' '+y.toFixed(2);
      }
      line.setAttribute('d',d);
      wave.append(line);
    }
    const descriptions=['Turn a prompt into a narrated motion graphic.','Arrange and animate your images with optional narration.','Write or paste your narration to create a single WAV file.'];
    let currentMode=-1;
    function position(){
      const button=nav.querySelector('[aria-pressed=true]');
      const index=[...nav.children].indexOf(button);
      nav.style.setProperty('--left',button.offsetLeft+'px');
      nav.style.setProperty('--width',button.offsetWidth+'px');
      if(index===currentMode)return;
      currentMode=index;
      const heading=document.querySelector('.intro>div');
      if(!matchMedia('(prefers-reduced-motion: reduce)').matches){
        heading.getAnimations().forEach(animation=>animation.cancel());
        heading.animate([{opacity:.2,transform:'translateY(6px)'},{opacity:1,transform:'translateY(0)'}],{duration:320,easing:'ease-out'});
      }
      document.querySelector('.intro h1').textContent=index===2?'Voiceover Studio':button.textContent;
      document.querySelector('.intro p').textContent=descriptions[index];
    }
    new MutationObserver(position).observe(nav,{attributes:true,subtree:true,attributeFilter:['aria-pressed']});
    const observer=new ResizeObserver(position);
    for(const b of nav.children) observer.observe(b);
    position();
    for(const slider of document.querySelectorAll('input[type=range]')){
      const paint=()=>slider.style.setProperty('--fill',100*(slider.value-slider.min)/(slider.max-slider.min)+'%');
      slider.addEventListener('input',paint);
      paint();
    }
    const panel=document.querySelector('#geminiSettings');
    panel.querySelector('summary').addEventListener('click',event=>{
      if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;
      event.preventDefault();
      const from=panel.offsetHeight;
      const expand=panel.dataset.closing==='yes'||!panel.open;
      panel.getAnimations().forEach(animation=>animation.cancel());
      panel.open=expand;
      const to=panel.offsetHeight;
      panel.open=true;
      panel.dataset.closing=expand?'no':'yes';
      panel.animate([{height:from+'px'},{height:to+'px'}],{duration:240,easing:'ease-out'}).onfinish=()=>{
        panel.open=expand;
        delete panel.dataset.closing;
      };
    });
  })();
