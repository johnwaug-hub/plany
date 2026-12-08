// ==================== AUTHENTICATION ====================

// Auth State Observer
auth.onAuthStateChanged(async (user) => {
    localStorage.removeItem('authPending');
    
    if (user) {
        // Account-switch guard: if a DIFFERENT account than last time is signing
        // in on this device, purge the previous account's device-local storage
        // (AI keys/name, MS/Moodle tokens, cached school year) so nothing bleeds
        // across accounts. Same-uid re-login keeps its own local state.
        try {
            const _lastUid = localStorage.getItem('plany_last_uid');
            if (_lastUid && _lastUid !== user.uid) clearAccountStorage();
            localStorage.setItem('plany_last_uid', user.uid);
        } catch (e) { console.warn('account-switch guard:', e); }

        currentUser = user;
        resetUserState();
        restoreConnectionState();
        elements.authScreen.classList.remove('active');
        elements.authScreen.classList.add('hidden');
        elements.appScreen.classList.remove('hidden');
        elements.appScreen.classList.add('active');
        const _nameText = document.getElementById('user-name-text');
        if (_nameText) _nameText.textContent = user.displayName || user.email.split('@')[0];
        elements.accountEmail.textContent = user.email;
        // Notify Capacitor bridge that auth resolved (dismisses splash screen)
        document.dispatchEvent(new CustomEvent('plany:auth-resolved'));
        
        // Create user document if it doesn't exist (for new Google users).
        // This check can transiently fail right after sign-in if the auth
        // token hasn't fully attached yet (seen in testing) -- if so, we
        // still proceed to loadUserData() below rather than leaving the app
        // on a blank screen. loadUserData()'s own per-collection try/catches
        // already degrade gracefully if something is still not ready.
        try {
            const userDoc = await db.collection('users').doc(user.uid).get();
            if (!userDoc.exists) {
                await db.collection('users').doc(user.uid).set({
                    name: user.displayName || '',
                    email: user.email,
                    createdAt: firebase.firestore.FieldValue.serverTimestamp()
                });
            }
        } catch (error) {
            console.error('Error in auth handler (user doc check):', error);
        }
        loadUserData();
    } else {
        console.log('No user logged in');
        currentUser = null;
        // v6.5.0: signed-out launches also dismiss the native splash (they sat
        // on it for the 4-second fallback)
        document.dispatchEvent(new CustomEvent('plany:auth-resolved'));
        resetUserState();
        elements.appScreen.classList.remove('active');
        elements.appScreen.classList.add('hidden');
        elements.authScreen.classList.remove('hidden');
        elements.authScreen.classList.add('active');
        hideLoading();
    }
});

// ==================== SIGN-IN: GOOGLE + APPLE ====================
// v6.11.0: inside the iOS/Android apps Google blocks its sign-in popup
// ("disallowed_useragent"), so the apps sign in natively through the
// @capacitor-firebase/authentication plugin (skipNativeAuth: true) and hand
// the returned token to the web Firebase SDK with signInWithCredential. The
// website keeps the popup. Sign in with Apple is offered in the iOS app
// (App Store guideline 4.8 requires it next to Google sign-in).
function nativePlatform() {
    const cap = window.Capacitor;
    return (cap && cap.isNativePlatform && cap.isNativePlatform()) ? cap.getPlatform() : null;
}
function nativeAuthPlugin() {
    const cap = window.Capacitor;
    if (!cap) return null;
    if (cap.Plugins && cap.Plugins.FirebaseAuthentication) return cap.Plugins.FirebaseAuthentication;
    return cap.registerPlugin ? cap.registerPlugin('FirebaseAuthentication') : null;
}
// The user closing the native sheet isn't an error worth showing.
function isSignInCancel(error) {
    const msg = String((error && (error.code || error.message)) || '').toLowerCase();
    return /cancel|12501|1001|popup-closed/.test(msg);
}

async function signInWithGoogle() {
    try {
        if (nativePlatform()) {
            const plugin = nativeAuthPlugin();
            if (!plugin) throw new Error('Native sign-in plugin unavailable');
            const result = await plugin.signInWithGoogle();
            const idToken = result && result.credential && result.credential.idToken;
            const accessToken = result && result.credential && result.credential.accessToken;
            if (!idToken && !accessToken) throw new Error('Google sign-in returned no token');
            await auth.signInWithCredential(firebase.auth.GoogleAuthProvider.credential(idToken || null, accessToken || null));
            return;   // onAuthStateChanged handles the rest
        }
        const provider = new firebase.auth.GoogleAuthProvider();
        provider.addScope('profile');
        provider.addScope('email');
        provider.setCustomParameters({
            prompt: 'select_account'
        });
        await auth.signInWithPopup(provider);
        // onAuthStateChanged will handle the rest
    } catch (error) {
        if (isSignInCancel(error)) return;
        console.error('Sign-in error:', error);
        showAuthError(friendlyAuthError(error));
    }
}

async function signInWithApple() {
    try {
        const plugin = nativeAuthPlugin();
        if (!plugin) throw new Error('Native sign-in plugin unavailable');
        const result = await plugin.signInWithApple({ skipNativeAuth: true });
        const cred = result && result.credential;
        if (!cred || !cred.idToken) throw new Error('Apple sign-in returned no token');
        const provider = new firebase.auth.OAuthProvider('apple.com');
        const userCred = await auth.signInWithCredential(provider.credential({ idToken: cred.idToken, rawNonce: cred.nonce }));
        // Apple only shares the name on the very first sign-in; keep it.
        const u = userCred && userCred.user;
        const given = (result.additionalUserInfo && result.additionalUserInfo.profile && result.additionalUserInfo.profile.givenName) || '';
        const family = (result.additionalUserInfo && result.additionalUserInfo.profile && result.additionalUserInfo.profile.familyName) || '';
        const fullName = (result.user && result.user.displayName) || [given, family].filter(Boolean).join(' ');
        if (u && !u.displayName && fullName) await u.updateProfile({ displayName: fullName }).catch(() => {});
    } catch (error) {
        if (isSignInCancel(error)) return;
        console.error('Apple sign-in error:', error);
        showAuthError(friendlyAuthError(error));
    }
}

// Verify buttons exist first
try {
    if (elements.googleLoginBtn) {
        elements.googleLoginBtn.addEventListener('click', () => {
            signInWithGoogle();
        });
    }
    
    if (elements.googleRegisterBtn) {
        elements.googleRegisterBtn.addEventListener('click', () => {
            signInWithGoogle();
        });
    }
    // Sign in with Apple: iOS app only.
    if (nativePlatform() === 'ios') {
        ['apple-login-btn', 'apple-register-btn'].forEach(id => {
            const btn = document.getElementById(id);
            if (!btn) return;
            btn.classList.remove('hidden');
            btn.addEventListener('click', () => signInWithApple());
        });
    }
} catch(e) {
    console.error('Button setup error:', e);
}

// ==================== PWA INSTALL ====================
let deferredPrompt;
const installBtnAuth = document.getElementById('install-btn-auth');
const installBtnApp = document.getElementById('install-btn-app');

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    // Show install buttons
    if (installBtnAuth) installBtnAuth.classList.remove('hidden');
    if (installBtnApp) installBtnApp.classList.remove('hidden');
});

function handleInstallClick() {
    if (!deferredPrompt) return;
    
    deferredPrompt.prompt();
    deferredPrompt.userChoice.then((choiceResult) => {
        if (choiceResult.outcome === 'accepted') {
            showToast('App installed! 🎉');
        }
        deferredPrompt = null;
        // Hide install buttons
        if (installBtnAuth) installBtnAuth.classList.add('hidden');
        if (installBtnApp) installBtnApp.classList.add('hidden');
    });
}

if (installBtnAuth) installBtnAuth.addEventListener('click', handleInstallClick);
if (installBtnApp) installBtnApp.addEventListener('click', handleInstallClick);

// Hide button if app is already installed
window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    if (installBtnAuth) installBtnAuth.classList.add('hidden');
    if (installBtnApp) installBtnApp.classList.add('hidden');
    showToast('App installed successfully! 🎉');
});

// Plain-language messages for Firebase auth errors (v6.1.0). The raw text
// read like "Firebase: Error (auth/invalid-credential)."
function friendlyAuthError(error) {
    const code = (error && error.code) || '';
    const map = {
        'auth/invalid-credential':      'That email and password don\'t match. Check them, or tap "Forgot password?".',
        'auth/wrong-password':          'That email and password don\'t match. Check them, or tap "Forgot password?".',
        'auth/user-not-found':          'That email and password don\'t match. Check them, or tap "Forgot password?".',
        'auth/invalid-email':           'That doesn\'t look like an email address.',
        'auth/missing-password':        'Enter your password.',
        'auth/email-already-in-use':    'There\'s already a Plany account for that email. Log in instead, or use "Forgot password?".',
        'auth/weak-password':           'Choose a password with at least 6 characters.',
        'auth/too-many-requests':       'Too many attempts. Wait a few minutes, or reset your password.',
        'auth/user-disabled':           'This account has been turned off. Contact support.',
        'auth/network-request-failed':  'Can\'t reach Plany. Check your internet connection and try again.',
        'auth/popup-closed-by-user':    'Sign-in was cancelled.',
        'auth/popup-blocked':           'Your browser blocked the sign-in window. Allow pop-ups for plany.work and try again.',
        'auth/unauthorized-domain':     'Sign-in isn\'t allowed from this address. Open Plany at plany.work.',
        'auth/missing-email':           'Enter your email address first.',
        'auth/account-exists-with-different-credential': 'That email already has a Plany account with a different sign-in. Sign in the way you did before (Google or email).',
        'auth/operation-not-allowed':   'That sign-in option isn\'t turned on yet. Use email and password for now.'
    };
    return map[code] || 'Something went wrong signing in. Please try again.';
}
function showAuthError(msg, ok = false) {
    elements.authError.textContent = msg;
    elements.authError.classList.toggle('auth-ok', !!ok);
    elements.authError.classList.remove('hidden');
}

// Forgot password
document.getElementById('forgot-password-link')?.addEventListener('click', async (e) => {
    e.preventDefault();
    const email = (document.getElementById('login-email')?.value || '').trim();
    if (!email) { showAuthError('Type your email address above, then tap "Forgot password?" again.'); document.getElementById('login-email')?.focus(); return; }
    try {
        await auth.sendPasswordResetEmail(email);
    } catch (error) {
        // Don't reveal whether an account exists; only surface fixable input errors.
        if (error.code === 'auth/invalid-email' || error.code === 'auth/network-request-failed' || error.code === 'auth/too-many-requests') {
            showAuthError(friendlyAuthError(error)); return;
        }
    }
    showAuthError(`If there's a Plany account for ${email}, a password-reset link is on its way. Check your inbox and spam folder.`, true);
});

// Email/Password Login
elements.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('login-email').value;
    const password = document.getElementById('login-password').value;
    
    showLoading();
    try {
        await auth.signInWithEmailAndPassword(email, password);
        elements.authError.classList.add('hidden');
    } catch (error) {
        showAuthError(friendlyAuthError(error));
        hideLoading();
    }
});

// Email/Password Register
elements.registerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('register-name').value;
    const email = document.getElementById('register-email').value;
    const password = document.getElementById('register-password').value;
    
    showLoading();
    try {
        const { user } = await auth.createUserWithEmailAndPassword(email, password);
        await user.updateProfile({ displayName: name });
        // Proves the email is theirs -- needed before a colleague's shared AI
        // key can be used, since those grants are made by email.
        user.sendEmailVerification().catch(err => console.warn('sendEmailVerification:', err.message));
        
        await db.collection('users').doc(user.uid).set({
            name,
            email,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        
        elements.authError.classList.add('hidden');
    } catch (error) {
        showAuthError(friendlyAuthError(error));
        hideLoading();
    }
});

// Toggle Forms
elements.showRegister.addEventListener('click', (e) => {
    e.preventDefault();
    elements.loginForm.classList.add('hidden');
    elements.registerForm.classList.remove('hidden');
    elements.authError.classList.add('hidden');
});

elements.showLogin.addEventListener('click', (e) => {
    e.preventDefault();
    elements.registerForm.classList.add('hidden');
    elements.loginForm.classList.remove('hidden');
    elements.authError.classList.add('hidden');
});

// Logout
// v6.0.2: sign-out removes this account's secrets from the device (AI keys,
// Microsoft/Moodle tokens). Before, they stayed in localStorage until a
// DIFFERENT account signed in -- a problem on a shared classroom computer.
// The AI key comes back automatically from the account backup on next login.
function signOutAndClear() {
    clearAccountSecrets();
    try { sessionStorage.clear(); } catch (_) {}
    return auth.signOut();
}
elements.logoutBtn.addEventListener('click', signOutAndClear);
elements.logoutBtnSettings?.addEventListener('click', signOutAndClear);

// ==================== DELETE ACCOUNT (v6.11.0) ====================
// App Store guideline 5.1.1(v). The deleteAccount Cloud Function removes the
// user's whole Firestore tree, uploaded files, shared records and the login.
// It requires a sign-in within the last 15 minutes.
const DELETE_ACCOUNT_URL = nativePlatform() ? 'https://plany.work/api/delete-account' : '/api/delete-account';
async function deleteMyAccount() {
    const user = auth.currentUser;
    if (!user) return;
    const btn = document.getElementById('delete-account-btn');
    const first = await planyConfirm(
        'Delete your Plany account?\n\nThis permanently deletes your account and everything in it: classes, lessons, ' +
        'calendar, students, sub days, curriculum files and shared links. This cannot be undone.\n\n' +
        'Tip: download a backup first from Data Export & Backup.',
        { title: 'Delete account', okText: 'Continue', danger: true });
    if (!first) return;
    const second = await planyConfirm('Last check: delete ' + (user.email || 'this account') + ' and all of its data forever?',
        { title: 'Delete account', okText: 'Delete forever', danger: true });
    if (!second) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Deleting…'; }
    try {
        const token = await user.getIdToken(true);
        const resp = await fetch(DELETE_ACCOUNT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
            body: JSON.stringify({ confirm: 'DELETE' })
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data.ok) {
            clearAccountSecrets();
            try { sessionStorage.clear(); } catch (_) {}
            try { localStorage.clear(); } catch (_) {}
            await auth.signOut().catch(() => {});
            await planyAlert('Your Plany account and all of its data have been deleted.', { title: 'Account deleted' });
            return;
        }
        if (data.error === 'requires_recent_login') {
            await planyAlert('For your security, please sign out, sign back in, and then tap Delete Account again.', { title: 'Sign in again' });
        } else {
            await planyAlert('Your account could not be deleted right now. Check your connection and try again, or email johnwaug@gmail.com.', { title: 'Not deleted' });
        }
    } catch (e) {
        console.error('Delete account failed:', e);
        await planyAlert('Your account could not be deleted right now. Check your connection and try again, or email johnwaug@gmail.com.', { title: 'Not deleted' });
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Delete Account'; }
    }
}
document.getElementById('delete-account-btn')?.addEventListener('click', deleteMyAccount);

