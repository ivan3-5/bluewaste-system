const header = document.querySelector('.header');
const menu = document.querySelector('.menu');
const navigation = document.querySelector('#primary');
function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  navigation.classList.toggle('open', open);
}
menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') !== 'true'));
navigation.addEventListener('click', event => {
  if (event.target.closest('a')) setMenu(false);
});
document.addEventListener('click', event => {
  if (menu.getAttribute('aria-expanded') === 'true' && !header.contains(event.target)) {
    setMenu(false);
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    setMenu(false);
    menu.focus();
  }
});
window.addEventListener('resize', () => {
  if (window.innerWidth > 760 && menu.getAttribute('aria-expanded') === 'true') {
    setMenu(false);
  }
});
const choices = Array.from(document.querySelectorAll('.modules a'));
const slidesTrack = document.querySelector('#slides');
const dotsWrap = document.querySelector('#slide-dots');
const prevBtn = document.querySelector('.slide-btn.prev');
const nextBtn = document.querySelector('.slide-btn.next');
const captionEl = document.querySelector('#shot-caption');
const expandLink = document.querySelector('#expand');

let activeGroups = [];
let activePlatform = '';
let slideIndex = 0;

function parseSlides(choice) {
  if (!('slides' in choice.dataset)) {
    return [{ src: choice.getAttribute('href'), label: choice.textContent }];
  }
  const raw = choice.dataset.slides.trim();
  if (!raw) return [];
  return raw.split(',').map(entry => {
    const [src, label] = entry.split('|');
    return { src: src.trim(), label: (label || choice.textContent).trim() };
  });
}

function chunkSlides(items, perSlide) {
  const groups = [];
  for (let i = 0; i < items.length; i += perSlide) {
    groups.push(items.slice(i, i + perSlide));
  }
  return groups;
}

function goToSlide(index) {
  if (!activeGroups.length) return;
  slideIndex = (index + activeGroups.length) % activeGroups.length;
  slidesTrack.style.transform = `translateX(-${slideIndex * 100}%)`;
  const group = activeGroups[slideIndex];
  const labels = group.map(item => item.label).join(' · ');
  const counter = activeGroups.length > 1 ? ` (${slideIndex + 1} / ${activeGroups.length})` : '';
  captionEl.textContent = `${activePlatform} · ${labels}${counter}`;
  expandLink.href = group[0].src;
  Array.from(dotsWrap.children).forEach((dot, idx) => {
    if (idx === slideIndex) dot.setAttribute('aria-current', 'true');
    else dot.removeAttribute('aria-current');
  });
}

function showScreenshot(choice) {
  choices.forEach(link => link.removeAttribute('aria-current'));
  choice.setAttribute('aria-current', 'true');
  activePlatform = choice.dataset.platform || '';
  const perSlide = Math.max(1, Number(choice.dataset.perSlide) || 1);
  activeGroups = chunkSlides(parseSlides(choice), perSlide);

  slidesTrack.innerHTML = '';
  dotsWrap.innerHTML = '';
  if (!activeGroups.length) {
    slidesTrack.style.transform = 'translateX(0)';
    prevBtn.hidden = true;
    nextBtn.hidden = true;
    dotsWrap.hidden = true;
    expandLink.hidden = true;
    captionEl.textContent = `${activePlatform} · ${choice.textContent}`;
    const empty = document.createElement('div');
    empty.className = 'slide-empty';
    empty.textContent = `No screenshots added for ${choice.textContent} yet.`;
    slidesTrack.appendChild(empty);
    return;
  }

  expandLink.hidden = false;
  const multi = activeGroups.length > 1;
  prevBtn.hidden = !multi;
  nextBtn.hidden = !multi;
  dotsWrap.hidden = !multi;

  activeGroups.forEach((group, idx) => {
    const groupEl = document.createElement('div');
    groupEl.className = 'slide-group';
    groupEl.dataset.count = String(group.length);

    group.forEach(slide => {
      const link = document.createElement('a');
      link.className = 'slide-item';
      link.href = slide.src;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.setAttribute('aria-label', `Open full-size screenshot: ${slide.label}`);
      const img = document.createElement('img');
      img.src = slide.src;
      img.alt = `${activePlatform} · ${slide.label}`;
      link.appendChild(img);
      groupEl.appendChild(link);
    });

    slidesTrack.appendChild(groupEl);

    if (multi) {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.setAttribute('aria-label', `Slide ${idx + 1}`);
      dot.addEventListener('click', () => goToSlide(idx));
      dotsWrap.appendChild(dot);
    }
  });

  goToSlide(0);
}

prevBtn.addEventListener('click', () => goToSlide(slideIndex - 1));
nextBtn.addEventListener('click', () => goToSlide(slideIndex + 1));
choices.forEach(choice => choice.addEventListener('click', event => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  showScreenshot(choice);
}));
showScreenshot(choices[0]);

const navLinks = Array.from(navigation.querySelectorAll('a[href^="#"]'));
const navTargets = navLinks
  .map(link => {
    const id = link.getAttribute('href').slice(1);
    const section = document.getElementById(id);
    return section ? { id, link, section } : null;
  })
  .filter(Boolean);

function setActiveNav(activeId) {
  navLinks.forEach(link => {
    const matches = link.getAttribute('href') === `#${activeId}`;
    if (matches) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  });
}

function updateActiveNav() {
  if (!navTargets.length) return;
  const headerHeight = header ? header.offsetHeight : 70;
  const probe = window.scrollY + headerHeight + Math.min(120, window.innerHeight * 0.18);
  const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;

  if (atBottom) {
    setActiveNav(navTargets[navTargets.length - 1].id);
    return;
  }

  let currentId = '';
  for (const item of navTargets) {
    if (item.section.offsetTop <= probe) {
      currentId = item.id;
    }
  }
  setActiveNav(currentId);
}

let navTicking = false;
function scheduleNavUpdate() {
  if (navTicking) return;
  navTicking = true;
  window.requestAnimationFrame(() => {
    navTicking = false;
    updateActiveNav();
  });
}

navLinks.forEach(link => {
  link.addEventListener('click', () => {
    const id = link.getAttribute('href').slice(1);
    setActiveNav(id);
  });
});

window.addEventListener('scroll', scheduleNavUpdate, { passive: true });
window.addEventListener('resize', scheduleNavUpdate, { passive: true });
window.addEventListener('hashchange', updateActiveNav);
updateActiveNav();

const demoSection = document.querySelector('#demo');
const demoVideo = document.querySelector('#demo-video');
const demoSeekBadge = document.querySelector('#demo-seek-badge');
const demoTimeEl = document.querySelector('#demo-time');
const demoSkipButtons = Array.from(document.querySelectorAll('.demo-skip-btn[data-seek]'));

if (demoSection && demoVideo) {
  let seekBadgeTimer = 0;
  let pendingSeekDelta = 0;

  function formatVideoTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function updateDemoTime() {
    if (!demoTimeEl) return;
    demoTimeEl.textContent = `${formatVideoTime(demoVideo.currentTime)} / ${formatVideoTime(demoVideo.duration)}`;
  }

  function showSeekFeedback(deltaSeconds) {
    if (!demoSeekBadge) return;
    const prefix = deltaSeconds > 0 ? `+${deltaSeconds}s` : `${deltaSeconds}s`;
    demoSeekBadge.textContent = `${prefix} · ${formatVideoTime(demoVideo.currentTime)}`;
    demoSeekBadge.hidden = false;
    window.clearTimeout(seekBadgeTimer);
    seekBadgeTimer = window.setTimeout(() => {
      demoSeekBadge.hidden = true;
    }, 750);
  }

  function seekDemoBy(deltaSeconds) {
    if (demoVideo.readyState < 1) {
      pendingSeekDelta += deltaSeconds;
      demoVideo.load();
      return;
    }
    const duration = demoVideo.duration;
    const current = Number.isFinite(demoVideo.currentTime) ? demoVideo.currentTime : 0;
    const target = Number.isFinite(duration)
      ? Math.min(duration, Math.max(0, current + deltaSeconds))
      : Math.max(0, current + deltaSeconds);
    demoVideo.currentTime = target;
    updateDemoTime();
    showSeekFeedback(deltaSeconds);
  }

  demoSkipButtons.forEach(button => {
    button.addEventListener('click', () => {
      const delta = Number(button.dataset.seek);
      if (Number.isFinite(delta) && delta !== 0) {
        seekDemoBy(delta);
      }
    });
  });

  demoVideo.addEventListener('loadedmetadata', () => {
    if (pendingSeekDelta !== 0) {
      const delta = pendingSeekDelta;
      pendingSeekDelta = 0;
      seekDemoBy(delta);
      return;
    }
    updateDemoTime();
  });

  ['durationchange', 'timeupdate', 'seeked'].forEach(evt => {
    demoVideo.addEventListener(evt, updateDemoTime);
  });
  updateDemoTime();

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;

    const target = event.target;
    if (target instanceof HTMLElement) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
    }

    const activeInsideDemo = demoSection.contains(document.activeElement);
    const videoPlaying = !demoVideo.paused && !demoVideo.ended;
    const rect = demoSection.getBoundingClientRect();
    const demoInView = rect.top < window.innerHeight * 0.78 && rect.bottom > window.innerHeight * 0.22;

    if (!activeInsideDemo && !videoPlaying && !demoInView) return;

    event.preventDefault();
    event.stopPropagation();
    seekDemoBy(event.key === 'ArrowRight' ? 5 : -5);
  }, { capture: true });
}
