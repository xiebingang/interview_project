/** Modern split-screen Login & Registration view (no 1-click role switcher). */

import { login, register } from '../auth.js';
import { showToast, withButtonLoading } from '../ui.js';
import { escapeHtml } from '../utils.js';

export function renderLoginPage(queryParams) {
  const root = document.getElementById('app-root');
  const nextRoute = queryParams.get('next') || '#/events';
  const signedOut = queryParams.get('signed_out') === '1';
  let activeTab = 'signin';

  function render() {
    root.innerHTML = `
      <div class="min-h-screen grid lg:grid-cols-2 bg-slate-950">
        <!-- Brand / Value Panel -->
        <div class="hidden lg:flex flex-col justify-between p-12 bg-gradient-to-br from-slate-900 via-slate-950 to-sky-950/40 border-r border-slate-800">
          <div>
            <div class="text-2xl font-bold tracking-tight text-sky-400">FlashTicket</div>
            <p class="text-xs text-slate-400 mt-1 font-mono">High-Concurrency Ticketing & Live Operations</p>
          </div>
          <div class="space-y-6 max-w-md">
            <h1 class="text-3xl font-bold leading-tight text-slate-100">
              Real-time seat maps built for flash-sale scale.
            </h1>
            <p class="text-sm text-slate-400 leading-relaxed">
              Atomic seat locking, sub-second multi-replica seat synchronization, constant-memory sales reporting, and live operational observability.
            </p>
            <div class="grid grid-cols-3 gap-3 pt-2 text-xs">
              <div class="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                <div class="text-emerald-400 font-bold text-base font-mono">0</div>
                <div class="text-slate-400 mt-0.5">Oversells Guaranteed</div>
              </div>
              <div class="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                <div class="text-sky-400 font-bold text-base font-mono">1s</div>
                <div class="text-slate-400 mt-0.5">Live Telemetry</div>
              </div>
              <div class="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                <div class="text-amber-400 font-bold text-base font-mono">100k</div>
                <div class="text-slate-400 mt-0.5">Fast Seat Import</div>
              </div>
            </div>
          </div>
          <div class="text-xs text-slate-500">
            Authenticated via Argon2id &amp; Redis-backed instant session revocation.
          </div>
        </div>

        <!-- Authentication Card -->
        <div class="flex items-center justify-center p-6 sm:p-10">
          <div class="w-full max-w-md space-y-6">
            <div class="lg:hidden text-center">
              <div class="text-2xl font-bold text-sky-400">FlashTicket</div>
              <p class="text-xs text-slate-400 mt-1">Sign in to book tickets or manage events</p>
            </div>

            ${signedOut ? `
              <div class="p-3 rounded-xl bg-emerald-950/60 border border-emerald-800 text-emerald-200 text-xs text-center">
                You have been signed out securely. Your previous token has been revoked.
              </div>` : ''}

            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl space-y-6">
              <!-- Mode Tabs -->
              <div class="grid grid-cols-2 p-1 rounded-xl bg-slate-950 border border-slate-800 text-sm">
                <button type="button" id="tab-signin" class="py-2 rounded-lg font-medium transition ${
                  activeTab === 'signin' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }">Sign In</button>
                <button type="button" id="tab-register" class="py-2 rounded-lg font-medium transition ${
                  activeTab === 'register' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }">Create Account</button>
              </div>

              <div id="auth-error-banner" class="hidden p-3 rounded-xl bg-rose-950/70 border border-rose-800 text-rose-200 text-xs"></div>

              <form id="auth-form" class="space-y-4" novalidate>
                <div class="space-y-1.5">
                  <label for="auth-email" class="block text-xs font-medium text-slate-300">Email address</label>
                  <input id="auth-email" type="email" autocomplete="email" required placeholder="you@example.com"
                    class="w-full bg-slate-950 border border-slate-800 focus:border-sky-500 focus:outline-none rounded-lg px-3.5 py-2.5 text-sm text-slate-100" />
                </div>

                <div class="space-y-1.5">
                  <label for="auth-password" class="block text-xs font-medium text-slate-300">Password</label>
                  <div class="relative">
                    <input id="auth-password" type="password" autocomplete="${activeTab === 'signin' ? 'current-password' : 'new-password'}" required placeholder="••••••••"
                      class="w-full bg-slate-950 border border-slate-800 focus:border-sky-500 focus:outline-none rounded-lg px-3.5 py-2.5 pr-16 text-sm text-slate-100" />
                    <button type="button" id="toggle-pw" class="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-200 px-1.5 py-0.5">Show</button>
                  </div>
                  ${activeTab === 'register' ? `<div id="pw-hint" class="text-[11px] text-slate-400">Must be at least 8 characters.</div>` : ''}
                </div>

                ${activeTab === 'register' ? `
                  <div class="space-y-1.5">
                    <label for="auth-confirm" class="block text-xs font-medium text-slate-300">Confirm password</label>
                    <input id="auth-confirm" type="password" autocomplete="new-password" required placeholder="Re-enter password"
                      class="w-full bg-slate-950 border border-slate-800 focus:border-sky-500 focus:outline-none rounded-lg px-3.5 py-2.5 text-sm text-slate-100" />
                  </div>
                  <p class="text-[11px] text-slate-500">New accounts are assigned the standard <span class="font-mono text-slate-300">User</span> role.</p>
                ` : ''}

                <button type="submit" id="auth-submit" class="w-full py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-sm font-semibold text-white transition">
                  ${activeTab === 'signin' ? 'Sign In' : 'Create Account'}
                </button>
              </form>
            </div>
          </div>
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
        hint.textContent = len >= 8 ? '✓ Meets minimum length (8+ chars)' : `${len}/8 characters minimum`;
        hint.className = `text-[11px] ${len >= 8 ? 'text-emerald-400' : 'text-slate-400'}`;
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

      if (!email || !email.includes('@')) return showError('Please enter a valid email address.');
      if (!password) return showError('Please enter your password.');

      if (activeTab === 'register') {
        const confirmPw = root.querySelector('#auth-confirm').value;
        if (password.length < 8) return showError('Password must be at least 8 characters.');
        if (password !== confirmPw) return showError('Passwords do not match.');

        await withButtonLoading(submitBtn, 'Creating account...', async () => {
          const regRes = await register(email, password);
          if (!regRes.ok) return showError(regRes.errorMessage);
          const logRes = await login(email, password);
          if (!logRes.ok) return showError(logRes.errorMessage);
          showToast('Account Created', `Signed in as ${email}`, 'ok', logRes.reqId);
          location.hash = nextRoute.startsWith('#/') ? nextRoute : '#/events';
        });
      } else {
        await withButtonLoading(submitBtn, 'Signing in...', async () => {
          const logRes = await login(email, password);
          if (!logRes.ok) return showError(logRes.errorMessage);
          showToast('Welcome back', `Signed in as ${email}`, 'ok', logRes.reqId);
          location.hash = nextRoute.startsWith('#/') ? nextRoute : '#/events';
        });
      }
    };
  }

  render();
  return () => {};
}
