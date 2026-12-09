/** Commercial SaaS Authentication View (#/login) — clean Linear/Vercel aesthetic, zero role switchers. */

import { login, register } from '../auth.js';
import { iconSvg } from '../icons.js';
import { showToast, withButtonLoading } from '../ui.js';
import { escapeHtml } from '../utils.js';

export function renderLoginPage(queryParams) {
  const root = document.getElementById('app-root');
  const nextRoute = queryParams.get('next') || '#/events';
  const signedOut = queryParams.get('signed_out') === '1';
  let activeTab = 'signin';

  function render() {
    root.innerHTML = `
      <div class="min-h-screen flex flex-col justify-between bg-canvas px-4 py-8">
        <!-- Minimal Header -->
        <div class="max-w-6xl w-full mx-auto flex items-center justify-between">
          <div class="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-zinc-100">
            <span class="w-6 h-6 rounded-md bg-indigo-500/15 border border-indigo-500/40 text-indigo-400 flex items-center justify-center">
              ${iconSvg('brand', 'w-3.5 h-3.5')}
            </span>
            <span>FlashTicket</span>
          </div>
          <a href="/docs" target="_blank" class="text-xs text-zinc-500 hover:text-zinc-300 font-mono">API Reference</a>
        </div>

        <!-- Centered Auth Panel -->
        <div class="w-full max-w-[380px] mx-auto space-y-5 my-auto py-8">
          <div class="space-y-1 text-center">
            <h1 class="text-xl font-semibold tracking-tight text-zinc-100">
              ${activeTab === 'signin' ? 'Sign in to FlashTicket' : 'Create your account'}
            </h1>
            <p class="text-xs text-zinc-400">
              ${activeTab === 'signin'
                ? 'Enter your account credentials to access ticketing and operations.'
                : 'Register a customer & organizer account in seconds.'}
            </p>
          </div>

          ${signedOut ? `
            <div class="px-3.5 py-2.5 rounded-md bg-emerald-500/10 border border-emerald-500/25 text-emerald-300 text-xs text-center">
              Signed out securely. Your previous session token has been revoked.
            </div>` : ''}

          <div class="bg-surface border border-hairline rounded-lg p-6 space-y-5">
            <!-- Segmented Mode Switch -->
            <div class="grid grid-cols-2 p-0.5 rounded-md bg-canvas border border-hairline text-xs">
              <button type="button" id="tab-signin" class="py-1.5 rounded font-medium transition ${
                activeTab === 'signin' ? 'bg-subtle text-zinc-100 border border-stroke/60' : 'text-zinc-400 hover:text-zinc-200'
              }">Sign In</button>
              <button type="button" id="tab-register" class="py-1.5 rounded font-medium transition ${
                activeTab === 'register' ? 'bg-subtle text-zinc-100 border border-stroke/60' : 'text-zinc-400 hover:text-zinc-200'
              }">Create Account</button>
            </div>

            <div id="auth-error-banner" class="hidden px-3 py-2.5 rounded-md bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs"></div>

            <form id="auth-form" class="space-y-4" novalidate>
              <div class="space-y-1.5">
                <label for="auth-email" class="block text-xs font-medium text-zinc-300">Email</label>
                <input id="auth-email" type="email" autocomplete="email" required placeholder="name@company.com"
                  class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600" />
              </div>

              <div class="space-y-1.5">
                <label for="auth-password" class="block text-xs font-medium text-zinc-300">Password</label>
                <div class="relative">
                  <input id="auth-password" type="password" autocomplete="${activeTab === 'signin' ? 'current-password' : 'new-password'}" required placeholder="••••••••"
                    class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 pr-14 text-sm text-zinc-100 placeholder:text-zinc-600" />
                  <button type="button" id="toggle-pw" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-zinc-400 hover:text-zinc-200 px-1.5 py-0.5">Show</button>
                </div>
                ${activeTab === 'register' ? `<div id="pw-hint" class="text-[11px] text-zinc-500">Minimum 8 characters required.</div>` : ''}
              </div>

              ${activeTab === 'register' ? `
                <div class="space-y-1.5">
                  <label for="auth-confirm" class="block text-xs font-medium text-zinc-300">Confirm password</label>
                  <input id="auth-confirm" type="password" autocomplete="new-password" required placeholder="Repeat password"
                    class="w-full bg-canvas border border-hairline focus:border-indigo-500 focus:outline-none rounded-md px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600" />
                </div>` : ''}

              <button type="submit" id="auth-submit" class="w-full py-2 rounded-md bg-indigo-500 hover:bg-indigo-400 text-xs font-medium text-white transition">
                ${activeTab === 'signin' ? 'Continue' : 'Create Account'}
              </button>
            </form>
          </div>
        </div>

        <!-- Subtle Footer -->
        <div class="text-center text-[11px] text-zinc-600">
          Protected by Argon2id credential hashing &amp; real-time session revocation.
        </div>
      </div>
    `;

    root.querySelector('#tab-signin').onclick = () => {
      activeTab = 'signin';
      render();
    };
    root.querySelector('#tab-register').onclick = () => {
      activeTab = 'register';
      render();
    };

    const pwInput = root.querySelector('#auth-password');
    const toggleBtn = root.querySelector('#toggle-pw');
    toggleBtn.onclick = () => {
      const showing = pwInput.type === 'text';
      pwInput.type = showing ? 'password' : 'text';
      toggleBtn.textContent = showing ? 'Show' : 'Hide';
    };

    if (activeTab === 'register') {
      const hint = root.querySelector('#pw-hint');
      pwInput.addEventListener('input', () => {
        const len = pwInput.value.length;
        hint.textContent = len >= 8 ? 'Meets 8-character requirement' : `${len} / 8 characters`;
        hint.className = `text-[11px] ${len >= 8 ? 'text-emerald-400' : 'text-zinc-500'}`;
      });
    }

    const errBanner = root.querySelector('#auth-error-banner');
    const showError = (msg) => {
      errBanner.textContent = msg;
      errBanner.classList.remove('hidden');
    };

    root.querySelector('#auth-form').onsubmit = async (e) => {
      e.preventDefault();
      errBanner.classList.add('hidden');
      const email = root.querySelector('#auth-email').value.trim();
      const password = pwInput.value;
      const submitBtn = root.querySelector('#auth-submit');

      if (!email || !email.includes('@')) return showError('Enter a valid email address.');
      if (!password) return showError('Enter your password.');

      if (activeTab === 'register') {
        const confirmPw = root.querySelector('#auth-confirm').value;
        if (password.length < 8) return showError('Password must be at least 8 characters.');
        if (password !== confirmPw) return showError('Passwords do not match.');

        await withButtonLoading(submitBtn, 'Creating account...', async () => {
          const regRes = await register(email, password);
          if (!regRes.ok) return showError(regRes.errorMessage);
          const logRes = await login(email, password);
          if (!logRes.ok) return showError(logRes.errorMessage);
          showToast('Account created', `Signed in as ${escapeHtml(email)}`, 'ok', logRes.reqId);
          location.hash = nextRoute.startsWith('#/') ? nextRoute : '#/events';
        });
      } else {
        await withButtonLoading(submitBtn, 'Signing in...', async () => {
          const logRes = await login(email, password);
          if (!logRes.ok) return showError(logRes.errorMessage);
          showToast('Signed in', email, 'ok', logRes.reqId);
          location.hash = nextRoute.startsWith('#/') ? nextRoute : '#/events';
        });
      }
    };
  }

  render();
  return () => {};
}
