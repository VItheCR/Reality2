(() => {
  'use strict';

  const page = document.body.dataset.page;

  function getSafeNextUrl() {
    const params = new URLSearchParams(window.location.search);
    const next = params.get('next');
    if (next && next.startsWith('/') && !next.startsWith('//')) {
      return next;
    }
    return '/dashboard.html';
  }

  function showError(message) {
    const el = document.getElementById('auth-error');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function clearError() {
    const el = document.getElementById('auth-error');
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  }

  async function initHomePage() {
    try {
      const meRes = await fetch('/api/me');
      if (meRes.ok) {
        const { user } = await meRes.json();
        const navGuest = document.getElementById('nav-guest');
        const navUser = document.getElementById('nav-user');
        const navEmail = document.getElementById('nav-email');
        const ctaPrimary = document.getElementById('hero-cta-primary');
        const ctaSecondary = document.getElementById('hero-cta-secondary');

        if (navGuest) navGuest.classList.add('hidden');
        if (navUser) navUser.classList.remove('hidden');
        if (navEmail) navEmail.textContent = user.email;
        if (ctaPrimary) {
          ctaPrimary.textContent = 'Open Dashboard';
          ctaPrimary.href = '/dashboard.html';
        }
        if (ctaSecondary) {
          ctaSecondary.classList.add('hidden');
        }
      }
    } catch {
      // Guest state remains active.
    }

    const listEl = document.getElementById('public-rooms-list');
    const countEl = document.getElementById('public-rooms-count');
    if (!listEl || !countEl) return;

    try {
      const res = await fetch('/api/rooms');
      if (!res.ok) throw new Error('Failed to load rooms');
      const { rooms } = await res.json();
      countEl.textContent = `${rooms.length} open`;

      listEl.textContent = '';
      if (rooms.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No live rooms right now. Register or log in to start the first room.';
        listEl.appendChild(empty);
        return;
      }

      rooms.forEach((room) => {
        const item = document.createElement('div');
        item.className = 'room-item';

        const info = document.createElement('div');
        info.className = 'room-item-info';

        const title = document.createElement('div');
        title.className = 'room-item-title';
        title.textContent = room.name;

        const meta = document.createElement('div');
        meta.className = 'room-item-meta';
        meta.textContent = `Host: ${room.ownerUsername} · ${room.participantCount} online`;

        info.appendChild(title);
        info.appendChild(meta);

        const joinLink = document.createElement('a');
        joinLink.className = 'btn btn-primary btn-sm';
        joinLink.href = `/room/${encodeURIComponent(room.id)}`;
        joinLink.textContent = 'Join Room';

        item.appendChild(info);
        item.appendChild(joinLink);
        listEl.appendChild(item);
      });
    } catch {
      countEl.textContent = 'Unavailable';
      listEl.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Could not load open rooms. Try refreshing the page.';
      listEl.appendChild(empty);
    }
  }

  async function redirectIfLoggedIn() {
    try {
      const res = await fetch('/api/me');
      if (res.ok) {
        window.location.replace(getSafeNextUrl());
      }
    } catch {
      // Ignore network errors while checking existing session.
    }
  }

  function preserveNextQuery(linkId) {
    const link = document.getElementById(linkId);
    if (!link || !window.location.search) return;
    link.href = `${link.getAttribute('href')}${window.location.search}`;
  }

  function initLoginPage() {
    redirectIfLoggedIn();
    preserveNextQuery('register-link');

    const form = document.getElementById('login-form');
    const submitBtn = document.getElementById('submit-btn');
    if (!form) return;

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      clearError();

      const email = document.getElementById('email').value.trim();
      const password = document.getElementById('password').value;

      if (!email || !password) {
        showError('Please enter both your email and password.');
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = 'Logging in...';

      try {
        const res = await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password })
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          showError(data.error || 'Login failed. Please check your credentials.');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Log In';
          return;
        }

        window.location.href = getSafeNextUrl();
      } catch {
        showError('Network error. Please try again.');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Log In';
      }
    });
  }

  function initRegisterPage() {
    redirectIfLoggedIn();
    preserveNextQuery('login-link');

    const form = document.getElementById('register-form');
    const submitBtn = document.getElementById('submit-btn');
    if (!form) return;

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      clearError();

      const email = document.getElementById('email').value.trim();
      const password = document.getElementById('password').value;
      const confirmPassword = document.getElementById('confirm-password').value;

      if (!email) {
        showError('Please enter a valid email address.');
        return;
      }
      if (password.length < 6) {
        showError('Password must be at least 6 characters long.');
        return;
      }
      if (password !== confirmPassword) {
        showError('Passwords do not match.');
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating account...';

      try {
        const res = await fetch('/api/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password })
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          showError(data.error || 'Could not create account.');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Create Account';
          return;
        }

        window.location.href = getSafeNextUrl();
      } catch {
        showError('Network error. Please try again.');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create Account';
      }
    });
  }

  if (page === 'home') {
    initHomePage();
  } else if (page === 'login') {
    initLoginPage();
  } else if (page === 'register') {
    initRegisterPage();
  }
})();
