/**
 * InternPilot - Professional Student Career & Opportunity Portal
 * Unified Minimalist Application JavaScript Logic
 */

// ==========================================================================
// APPLICATION STATE
// ==========================================================================

const state = {
  activeTab: 'home',
  pendingTab: null,
  adminSection: 'overview',
  user: null,
  savedIds: new Set(),
  search: {
    q: '',
    location: '',
    type: 'all',
    workMode: '',
    experience: '',
    title: '',
    skills: '',
    company: '',
    postedWithinDays: '',
    hasSalary: false,
    sortBy: 'newest',
    page: 1,
    limit: 15,
    total: 0,
    totalPages: 1
  },
  currentOpportunities: [],
  currentRecommendations: [],
  activeDetailOpp: null
};

// ==========================================================================
// INITIALIZATION
// ==========================================================================

document.addEventListener('DOMContentLoaded', async () => {
  const path = window.location.pathname.replace(/\/+$/, '').toLowerCase();
  const latestFeed = (!path || path === '/dashboard') && !window.location.hash
    ? loadHomeLatest()
    : null;
  initializePasswordRecovery();
  localStorage.removeItem('internpilot_token');
  localStorage.removeItem('internpilot_user');
  try {
    const response = await fetch('/api/auth/me', { cache: 'no-store' });
    if (response.ok) state.user = await response.json();
  } catch (error) {
    console.warn('Could not restore your session:', error);
  }
  updateUserInterface();

  // Check URL pathname or query parameters for navigation/redirects
  const urlParams = new URLSearchParams(window.location.search);
  const redirectTarget = urlParams.get('redirect') || (path === '/admin' ? '/admin' : null);
  const authPrompt = urlParams.get('auth') || (path === '/login' ? 'login' : path === '/register' ? 'register' : null);
  const errorMsg = urlParams.get('error');

  if (errorMsg === 'unauthorized') {
    showToast('Admin access required. Please sign in with an administrator account.');
  }

  if (authPrompt && !state.user) {
    showAuthModal(authPrompt === 'register' ? 'register' : 'login');
  }

  // Handle direct tab routing based on path
  if (path === '/jobs' || path === '/opportunities' || path === '/career/jobs') {
    switchTab('jobs');
  } else if (path === '/recommended') {
    switchTab('recommended');
  } else if (path === '/saved') {
    switchTab('saved');
  } else if (path === '/applications') {
    switchTab('applications');
  } else if (path === '/profile') {
    switchTab('profile');
  } else if (path === '/onboarding' || window.location.hash === '#onboarding') {
    startOnboardingWizard();
  }

  // If user requested #admin or /admin or redirect to /admin
  if (window.location.hash === '#admin' || redirectTarget === '/admin' || path === '/admin') {
    if (state.user?.role === 'ADMIN') {
      switchTab('admin');
    } else {
      showToast('Admin privileges required. Access denied.');
    }
  }

  if (errorMsg || urlParams.get('auth') || urlParams.get('redirect')) {
    if (window.history && window.history.replaceState) {
      window.history.replaceState({}, document.title, window.location.pathname + (window.location.hash || ''));
    }
  }

  loadSavedIds();
  startLiveFeedWatcher();
  if (state.activeTab === 'home') await loadHomeFeeds(latestFeed || loadHomeLatest());
});

// ==========================================================================
// API CLIENT & AUTHENTICATION
// ==========================================================================

async function fetchWithAuth(url, options = {}) {
  const user = state.user;
  const headers = new Headers(options.headers);
  headers.set('X-InternPilot-Request', '1');
  try {
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401 && user && state.user === user) {
      const tab = state.activeTab;
      clearSessionUI();
      if (tab !== 'home' && tab !== 'jobs') switchTab(tab);
    }
    return res;
  } catch (err) {
    console.error('API Network Error:', err);
    throw err;
  }
}

function clearSessionUI() {
  state.user = null;
  state.pendingTab = null;
  state.savedIds.clear();
  state.currentRecommendations = [];
  document.getElementById('badge-apps-count').textContent = '0';
  document.getElementById('home-rec-list').replaceChildren();
  document.getElementById('profile-form').reset();
  closeAccountMenu();
  closeAddAppModal();
  closeResumeReviewModal();
  closeDetailsDrawer();
  updateSavedBadges();
  updateUserInterface();
  if (state.activeTab !== 'home' && state.activeTab !== 'jobs') switchTab('home');
}

/**
 * Safely parse HTTP response, handling JSON, empty bodies, and HTML error pages.
 * Never throws "Unexpected end of JSON input".
 */
async function safeApiResponse(res) {
  const contentType = (res.headers && res.headers.get('content-type')) || '';
  const rawText = await res.text();
  let data = null;

  if (rawText && rawText.trim()) {
    try {
      data = JSON.parse(rawText);
    } catch (parseErr) {
      // Body is not JSON (e.g. HTML 502/504 error page from reverse proxy or server crash)
      if (!res.ok) {
        let msg = `Server returned status ${res.status}`;
        if (rawText.includes('<title>')) {
          const titleMatch = rawText.match(/<title>([^<]+)<\/title>/i);
          if (titleMatch && titleMatch[1]) {
            msg += `: ${titleMatch[1].trim()}`;
          }
        }
        throw new Error(msg);
      }
      data = { message: rawText };
    }
  }

  if (!res.ok) {
    if (Array.isArray(data?.detail)) {
      throw new Error(data.detail.map(({ loc, msg }) => {
        const label = String(loc?.at(-1) || 'value').replaceAll('_', ' ');
        return label.charAt(0).toUpperCase() + label.slice(1) + ' - ' + msg.replace(/^Value error, /, '');
      }).join(' '));
    }
    const errorMsg = data?.detail || data?.error || data?.message || `Request failed with status ${res.status}`;
    throw new Error(typeof errorMsg === 'string' ? errorMsg : JSON.stringify(errorMsg));
  }

  return data || {};
}

function updateUserInterface() {
  const userNameEl = document.getElementById('current-user-name');
  const userRoleEl = document.getElementById('current-user-role');
  const authBtn = document.getElementById('btn-auth-action');
  const logoutBtn = document.getElementById('btn-logout-action');
  const adminNav = document.getElementById('admin-nav-container');

  // New SaaS Header elements
  const headerSigninBtn = document.getElementById('btn-header-signin');
  const accountTriggerBtn = document.getElementById('btn-account-menu-trigger');
  const accountInitialsEl = document.getElementById('account-avatar-initials');
  const menuUserName = document.getElementById('menu-user-name');
  const menuUserEmail = document.getElementById('menu-user-email');
  const menuUserRole = document.getElementById('menu-user-role');
  const menuAdminItem = document.getElementById('menu-admin-item');

  if (state.user) {
    const displayName = state.user.name || (state.user.role === 'ADMIN' ? 'Administrator' : 'Student Candidate');
    const displayEmail = state.user.email || 'user@internpilot.local';
    const displayRole = state.user.role === 'ADMIN' ? 'SYSTEM ADMINISTRATOR' : 'STUDENT';
    const initials = displayName.split(' ').filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase() || 'IP';

    if (userNameEl) userNameEl.textContent = displayName;
    if (userRoleEl) {
      userRoleEl.textContent = state.user.role || 'STUDENT';
      userRoleEl.className = `role-tag ${state.user.role === 'ADMIN' ? 'admin' : ''}`;
    }
    if (authBtn) authBtn.style.display = 'none';
    if (logoutBtn) logoutBtn.style.display = 'inline-block';
    if (adminNav) adminNav.style.display = (state.user.role === 'ADMIN') ? 'block' : 'none';

    // Update Header SaaS Menu
    if (headerSigninBtn) headerSigninBtn.style.display = 'none';
    if (accountTriggerBtn) accountTriggerBtn.style.display = 'inline-flex';
    if (accountInitialsEl) accountInitialsEl.textContent = initials;
    if (menuUserName) menuUserName.textContent = displayName;
    if (menuUserEmail) menuUserEmail.textContent = displayEmail;
    if (menuUserRole) menuUserRole.textContent = displayRole;
    if (menuAdminItem) menuAdminItem.style.display = (state.user.role === 'ADMIN') ? 'block' : 'none';

    // Update Dashboard Welcome Banner
    updateUserProfileUI();
  } else {
    if (userNameEl) userNameEl.textContent = 'Guest';
    if (userRoleEl) {
      userRoleEl.textContent = 'GUEST';
      userRoleEl.className = 'role-tag';
    }
    if (authBtn) authBtn.style.display = 'inline-block';
    if (logoutBtn) logoutBtn.style.display = 'none';
    if (adminNav) adminNav.style.display = 'none';

    // Unauthenticated Header
    if (headerSigninBtn) headerSigninBtn.style.display = 'inline-flex';
    if (accountTriggerBtn) accountTriggerBtn.style.display = 'none';
    if (menuAdminItem) menuAdminItem.style.display = 'none';

    const dashBanner = document.getElementById('dashboard-user-banner');
    if (dashBanner) dashBanner.style.display = 'none';
  }
}

async function updateUserProfileUI() {
  if (!state.user) return;
  const dashBanner = document.getElementById('dashboard-user-banner');
  const dashWelcomeName = document.getElementById('dash-welcome-name');
  const completenessText = document.getElementById('dash-completeness-text');
  const missingText = document.getElementById('dash-missing-text');

  if (dashBanner) dashBanner.style.display = 'block';
  if (dashWelcomeName) {
    const firstName = (state.user.name || 'Student').split(' ')[0];
    dashWelcomeName.textContent = `Welcome back, ${firstName}`;
  }

  try {
    const res = await fetchWithAuth('/api/student/completeness');
    if (res && res.ok) {
      const data = await res.json();
      if (completenessText) completenessText.textContent = `Profile completeness: ${data.score}%`;
      if (missingText) {
        if (data.missing && data.missing.length > 0) {
          missingText.textContent = `Missing: ${data.missing.slice(0, 2).join(', ')}`;
          missingText.style.display = 'block';
        } else {
          missingText.style.display = 'none';
        }
      }
    }
  } catch (e) {
    // Non-fatal
  }
}

// Top Navbar Account Dropdown Helpers
function toggleAccountMenu(event) {
  if (event) event.stopPropagation();
  const menu = document.getElementById('account-dropdown-menu');
  if (menu) {
    menu.classList.toggle('active');
  }
}

function closeAccountMenu() {
  const menu = document.getElementById('account-dropdown-menu');
  if (menu) menu.classList.remove('active');
}

function toggleNotificationsMenu(event) {
  if (event) event.stopPropagation();
  showToast('Notifications: You have 0 unread alerts.');
}

// Global click listener to close popover dropdown
document.addEventListener('click', (e) => {
  const menu = document.getElementById('account-dropdown-menu');
  const trigger = document.getElementById('btn-account-menu-trigger');
  if (menu && menu.classList.contains('active')) {
    if (!menu.contains(e.target) && !trigger.contains(e.target)) {
      menu.classList.remove('active');
    }
  }
});

// Phase 1: Password Visibility & Forgot Password
function togglePasswordVisibility(inputId, btn) {
  const input = document.getElementById(inputId);
  if (!input) return;
  if (input.type === 'password') {
    input.type = 'text';
    btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;
  } else {
    input.type = 'password';
    btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
  }
}

// Phase 2: Onboarding Mode Selection (Manual vs Fast Resume)
function chooseOnboardingMode(mode) {
  const choiceView = document.getElementById('ob-choice-view');
  const stepsContainer = document.getElementById('ob-wizard-steps-container');

  if (mode === 'manual') {
    if (choiceView) choiceView.style.display = 'none';
    if (stepsContainer) stepsContainer.style.display = 'block';
    nextOnboardingStep(1);
  } else if (mode === 'choice') {
    if (choiceView) choiceView.style.display = 'block';
    if (stepsContainer) stepsContainer.style.display = 'none';
  }
}

// Global cached extracted profile data for review
let _extractedProfileCache = null;

async function handleFastResumeUpload(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  if (file.size === 0 || file.size > 10 * 1024 * 1024) {
    showToast('Choose a PDF larger than zero bytes and no larger than 10 MB.');
    return;
  }
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('Only PDF resume documents are supported.');
    return;
  }

  showToast('Uploading and analyzing resume...');
  const formData = new FormData();
  formData.append('file', file);

  try {
    const res = await fetchWithAuth('/api/student/resume?apply_to_profile=false', {
      method: 'POST',
      body: formData
    });

    const data = await safeApiResponse(res);
    _extractedProfileCache = data.extracted_data || {};

    // Populate review modal
    document.getElementById('rev-name').value = _extractedProfileCache.name || state.user?.name || '';
    document.getElementById('rev-email').value = _extractedProfileCache.email || state.user?.email || '';
    document.getElementById('rev-phone').value = _extractedProfileCache.phone || '';

    const edu = (_extractedProfileCache.education && _extractedProfileCache.education[0]) || {};
    document.getElementById('rev-college').value = edu.college || '';
    document.getElementById('rev-degree').value = edu.degree || '';
    document.getElementById('rev-branch').value = edu.branch || '';
    document.getElementById('rev-grad-year').value = edu.graduation_year || '';

    const skills = _extractedProfileCache.skills || [];
    document.getElementById('rev-skills').value = skills.join(', ');

    const projects = _extractedProfileCache.projects || [];
    document.getElementById('rev-projects').value = projects.join(', ');

    const roles = _extractedProfileCache.preferred_roles || [];
    document.getElementById('rev-roles').value = roles.join(', ');

    const reviewModal = document.getElementById('resume-review-modal');
    if (reviewModal) reviewModal.style.display = 'flex';
  } catch (err) {
    showToast('Resume extraction error: ' + err.message);
  }
}

function closeResumeReviewModal() {
  const modal = document.getElementById('resume-review-modal');
  if (modal) modal.style.display = 'none';
}

async function confirmExtractedProfile() {
  const name = document.getElementById('rev-name')?.value.trim();
  const email = document.getElementById('rev-email')?.value.trim();
  const phone = document.getElementById('rev-phone')?.value.trim();
  const college = document.getElementById('rev-college')?.value.trim();
  const degree = document.getElementById('rev-degree')?.value.trim();
  const branch = document.getElementById('rev-branch')?.value.trim();
  const gradYear = parseInt(document.getElementById('rev-grad-year')?.value, 10) || undefined;
  const skills = document.getElementById('rev-skills')?.value.split(',').map(s => s.trim()).filter(Boolean) || [];
  const projects = document.getElementById('rev-projects')?.value.split(',').map(s => s.trim()).filter(Boolean) || [];
  const roles = document.getElementById('rev-roles')?.value.split(',').map(s => s.trim()).filter(Boolean) || [];

  if (state.user) {
    try {
      const response = await fetchWithAuth('/api/student', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name || state.user?.name,
          email: email || state.user?.email,
          phone: phone || undefined,
          education: degree || college || undefined,
          branch: branch || undefined,
          graduation_year: gradYear,
          skills,
          projects,
          preferred_roles: roles.length ? roles : undefined
        })
      });
      await safeApiResponse(response);
    } catch (e) {
      showToast(e.message || 'Could not save your profile.');
      return;
    }
  }

  closeResumeReviewModal();
  showToast('Profile confirmed & saved successfully! Discovering top opportunities...');
  await updateUserProfileUI();
  switchTab('home');
}

// Phase 2: User Onboarding Flow
function nextOnboardingStep(stepNum) {
  document.querySelectorAll('.onboarding-step-view').forEach(el => el.classList.remove('active'));
  const targetView = document.getElementById(`ob-view-${stepNum}`);
  if (targetView) targetView.classList.add('active');

  for (let i = 1; i <= 5; i++) {
    const ind = document.getElementById(`ob-step-node-${i}`);
    if (!ind) continue;
    ind.classList.remove('active', 'completed');
    if (i < stepNum) ind.classList.add('completed');
    else if (i === stepNum) ind.classList.add('active');
  }
}

function startOnboardingWizard() {
  switchTab('onboarding');
  chooseOnboardingMode('choice');
}

function skipOnboardingStep(stepNum) {
  nextOnboardingStep(stepNum);
}

async function finishOnboarding() {
  const name = document.getElementById('ob-name')?.value.trim();
  const phone = document.getElementById('ob-phone')?.value.trim();
  const college = document.getElementById('ob-college')?.value.trim();
  const degree = document.getElementById('ob-education')?.value.trim();
  const branch = document.getElementById('ob-branch')?.value.trim();
  const gradYear = parseInt(document.getElementById('ob-grad-year')?.value, 10) || 2026;
  const grade = document.getElementById('ob-cgpa').value.trim();
  const cgpa = grade ? Number(grade) : null;
  if (grade && (!Number.isFinite(cgpa) || cgpa < 0 || cgpa > 10)) {
    nextOnboardingStep(2);
    showToast('Enter a CGPA between 0 and 10.');
    document.getElementById('ob-cgpa').focus();
    return;
  }
  const skills = document.getElementById('ob-skills')?.value.split(',').map(s => s.trim()).filter(Boolean) || [];
  const projects = document.getElementById('ob-projects')?.value.split(',').map(s => s.trim()).filter(Boolean) || [];
  const roles = document.getElementById('ob-roles')?.value.split(',').map(s => s.trim()).filter(Boolean) || [];
  const locations = document.getElementById('ob-locations')?.value.split(',').map(s => s.trim()).filter(Boolean) || [];
  const remote = document.getElementById('ob-remote')?.checked !== false;

  // Persist to profile API if signed in
  if (state.user) {
    try {
      const response = await fetchWithAuth('/api/student', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name || state.user?.name,
          phone,
          education: degree || college || undefined,
          branch: branch || undefined,
          graduation_year: gradYear,
          cgpa,
          skills,
          projects,
          preferred_roles: roles,
          preferred_locations: locations,
          remote_preference: remote
        })
      });
      await safeApiResponse(response);
    } catch (e) {
      showToast(e.message || 'Could not save your profile.');
      return;
    }
  }

  showToast('Profile configured successfully! Discovering top opportunities...');
  await updateUserProfileUI();
  switchTab('home');
}

async function handleLogout() {
  try {
    const response = await fetchWithAuth('/api/auth/logout', { method: 'POST' });
    await safeApiResponse(response);
  } catch (error) {
    showToast(error.message || 'Could not sign out. Please try again.');
    return;
  }
  clearSessionUI();
  showToast('Signed out successfully.');
  switchTab('home');
}

// ==========================================================================
// DEMO PERSONA SWITCHING
// ==========================================================================

async function switchDemoPersona(personaId) {
  try {
    const btnA = document.getElementById('btn-demo-a');
    const btnB = document.getElementById('btn-demo-b');
    const btnAdmin = document.getElementById('btn-demo-admin');

    if (personaId === 'student_a') {
      if (btnA) btnA.classList.add('active');
      if (btnB) btnB.classList.remove('active');
    } else {
      if (btnA) btnA.classList.remove('active');
      if (btnB) btnB.classList.add('active');
    }

    const res = await fetchWithAuth(`/api/student/demo/${personaId}`, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to switch persona');
    
    // Auto login
    const email = (personaId === 'student_a') ? 'debasis.behera@example.edu' : 'priya.web@example.edu';
    const name = (personaId === 'student_a') ? 'Debasis Behera' : 'Priya Patel';

    state.user = {
      id: personaId,
      email: email,
      name: name,
      role: 'STUDENT'
    };
    updateUserInterface();
    showToast(`Switched candidate profile to: ${name}`);

    await loadSavedIds();
    if (state.activeTab === 'home') loadHomeFeeds();
    if (state.activeTab === 'jobs') executeSearch();
    if (state.activeTab === 'recommended') loadRecommendations();
    if (state.activeTab === 'profile') loadProfile();
  } catch (e) {
    showToast('Error switching persona: ' + e.message);
  }
}

// ==========================================================================
// NAVIGATION & TABS
// ==========================================================================

function switchTab(tabId) {
  if (!state.user && ['recommended', 'saved', 'applications', 'profile', 'onboarding'].includes(tabId)) {
    state.pendingTab = tabId;
    showAuthModal('login');
    return;
  }
  state.activeTab = tabId;

  document.querySelectorAll('.tab-view').forEach(el => el.classList.remove('active'));
  const targetView = document.getElementById(`tab-${tabId}`);
  if (targetView) targetView.classList.add('active');

  document.querySelectorAll('.nav-link').forEach(el => {
    if (el.getAttribute('data-tab') === tabId) {
      el.classList.add('active');
    } else {
      el.classList.remove('active');
    }
  });

  const navMenu = document.getElementById('nav-menu');
  if (navMenu) navMenu.classList.remove('mobile-open');

  if (tabId === 'home') {
    loadHomeFeeds();
  } else if (tabId === 'jobs') {
    executeSearch();
  } else if (tabId === 'recommended') {
    loadRecommendations();
  } else if (tabId === 'saved') {
    loadSavedOpportunities();
  } else if (tabId === 'applications') {
    loadApplications();
  } else if (tabId === 'profile') {
    loadProfile();
  } else if (tabId === 'admin') {
    if (state.user?.role !== 'ADMIN') {
      showToast('Admin access required. Please sign in with an administrator account.');
      showAuthModal('login');
      switchTab('home');
      return;
    }
    switchAdminSection(state.adminSection || 'dashboard');
  }

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function toggleMobileMenu() {
  const navMenu = document.getElementById('nav-menu');
  if (navMenu) navMenu.classList.toggle('mobile-open');
}

// ==========================================================================
// HOME PAGE SEARCH & FEEDS
// ==========================================================================

function executeHomeSearch() {
  const q = document.getElementById('home-search-query')?.value.trim() || '';
  const loc = document.getElementById('home-search-location')?.value.trim() || '';
  
  const qInput = document.getElementById('search-query-input');
  const locInput = document.getElementById('search-location-input');
  if (qInput) qInput.value = q;
  if (locInput) locInput.value = loc;
  const locationFilter = document.getElementById('filter-location-input');
  if (locationFilter) locationFilter.value = loc;

  state.search.q = q;
  state.search.location = loc;
  state.search.page = 1;

  switchTab('jobs');
}

function quickFilterHome(filterType) {
  resetAllFilters(false);
  if (filterType === 'internship') state.search.type = 'internship';
  else if (filterType === 'job') state.search.type = 'job';
  else if (filterType === 'remote') state.search.workMode = 'remote';
  else if (filterType === 'fresher') state.search.experience = 'fresher';

  syncQuickFilters();
  switchTab('jobs');
}

async function loadHomeLatest() {
  const container = document.getElementById('home-latest-list');
  if (!container) return;
  try {
    const res = await fetch('/api/opportunities?limit=4&sort_by=newest&verified_only=true');
    if (res.ok) {
      const items = await res.json();
      renderOpportunityCards(container, Array.isArray(items) ? items : (items.items || []));
    }
  } catch (error) {
    console.warn('Error loading latest verified:', error);
  }
}

async function loadHomeFeeds(latestFeed = loadHomeLatest()) {
  const user = state.user;
  const recContainer = document.getElementById('home-rec-list');
  // Load 3 top recommendations
  if (recContainer && state.user) {
    if (!recContainer.hasChildNodes()) {
      recContainer.innerHTML = '<div class="loading-state" role="status">Finding your recommendations…</div>';
    }
    try {
      const res = await fetchWithAuth('/api/matching/recommendations?min_score=30&limit=3');
      if (!res.ok) throw new Error('Recommendations request failed');
      const recs = await res.json();
      const mapped = (Array.isArray(recs) ? recs : []).slice(0, 3).map(r => ({
        id: r.opportunity_id || r.id,
        title: r.title,
        company: r.company,
        location: r.location,
        opportunity_type: r.opportunity_type,
        experience: r.experience,
        stipend: r.stipend,
        salary: r.salary,
        skills: r.matched_skills || [],
        apply_url: r.apply_url,
        verification_status: r.verification_status || 'VERIFIED',
        deadline: r.deadline,
        match_score: r.match_score
      }));
      if (state.user === user) renderOpportunityCards(recContainer, mapped, true);
    } catch (e) {
      console.warn('Error loading home recs:', e);
      if (state.user === user) {
        recContainer.innerHTML = '<div class="loading-state">Recommendations are temporarily unavailable.</div>';
      }
    }
  }

  await latestFeed;
}

// ==========================================================================
// FIND OPPORTUNITIES (SEARCH & FILTER ENGINE)
// ==========================================================================

function handleSearchInput(event) {
  if (event.key === 'Enter') {
    executeSearch();
  }
}

function executeSearch() {
  const queryInput = document.getElementById('search-query-input');
  const locInput = document.getElementById('search-location-input');

  state.search.q = queryInput ? queryInput.value.trim() : '';
  state.search.location = locInput ? locInput.value.trim() : '';
  const locationFilter = document.getElementById('filter-location-input');
  if (locationFilter) locationFilter.value = state.search.location;
  state.search.page = 1;

  loadOpportunities();
}

function syncQuickFilters() {
  const selected = new Set([state.search.type, state.search.workMode, state.search.experience]);
  document.querySelectorAll('.filter-pill[data-filter]').forEach(button => {
    const active = selected.has(button.dataset.filter);
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function setQuickTypeFilter(typeVal) {
  state.search.type = typeVal;
  state.search.page = 1;

  syncQuickFilters();
  loadOpportunities();
}

function toggleQuickWorkMode(modeVal) {
  state.search.workMode = (state.search.workMode === modeVal) ? '' : modeVal;
  state.search.page = 1;

  syncQuickFilters();
  loadOpportunities();
}

function toggleQuickExperience(expVal) {
  state.search.experience = (state.search.experience === expVal) ? '' : expVal;
  state.search.page = 1;

  syncQuickFilters();
  loadOpportunities();
}

function applyCompactFilters() {
  const locVal = document.getElementById('filter-location-input')?.value.trim() || '';
  const roleVal = document.getElementById('filter-role-input')?.value.trim() || '';
  const skillsVal = document.getElementById('filter-skills-input')?.value.trim() || '';
  const compVal = document.getElementById('filter-company-input')?.value.trim() || '';
  const salVal = document.getElementById('filter-salary-select')?.value || '';
  const postedVal = document.getElementById('filter-posted-select')?.value || '';

  state.search.location = locVal;
  const locationSearch = document.getElementById('search-location-input');
  if (locationSearch) locationSearch.value = locVal;
  state.search.title = roleVal;
  state.search.skills = skillsVal;
  state.search.company = compVal;
  state.search.hasSalary = salVal === 'has_salary';
  state.search.postedWithinDays = postedVal;
  state.search.page = 1;

  loadOpportunities();
}

function resetAllFilters(reload = true) {
  state.search = {
    q: '',
    location: '',
    type: 'all',
    workMode: '',
    experience: '',
    title: '',
    skills: '',
    company: '',
    postedWithinDays: '',
    hasSalary: false,
    sortBy: 'newest',
    page: 1,
    limit: 15,
    total: 0,
    totalPages: 1
  };

  const qInp = document.getElementById('search-query-input');
  const locInp = document.getElementById('search-location-input');
  const fLoc = document.getElementById('filter-location-input');
  const fRole = document.getElementById('filter-role-input');
  const fSkills = document.getElementById('filter-skills-input');
  const fComp = document.getElementById('filter-company-input');
  const fSal = document.getElementById('filter-salary-select');
  const fPost = document.getElementById('filter-posted-select');
  const sort = document.getElementById('sort-select');

  if (qInp) qInp.value = '';
  if (locInp) locInp.value = '';
  if (fLoc) fLoc.value = '';
  if (fRole) fRole.value = '';
  if (fSkills) fSkills.value = '';
  if (fComp) fComp.value = '';
  if (fSal) fSal.value = '';
  if (fPost) fPost.value = '';
  if (sort) sort.value = 'newest';

  syncQuickFilters();
  if (reload) loadOpportunities();
}

function handleSortChange() {
  const sortSel = document.getElementById('sort-select');
  if (sortSel) {
    state.search.sortBy = sortSel.value;
    state.search.page = 1;
    loadOpportunities();
  }
}

let opportunitiesRequest = 0;

async function loadOpportunities({ silent = false } = {}) {
  const container = document.getElementById('jobs-cards-list');
  if (!container) return;

  const request = ++opportunitiesRequest;
  if (!silent) container.innerHTML = '<div class="loading-state">Loading verified opportunities...</div>';

  const params = new URLSearchParams();
  if (state.search.q) params.append('q', state.search.q);
  if (state.search.title) params.append('title', state.search.title);
  if (state.search.location) params.append('location', state.search.location);
  if (state.search.type && state.search.type !== 'all') params.append('type', state.search.type);
  if (state.search.workMode) params.append('work_mode', state.search.workMode);
  if (state.search.experience) params.append('experience', state.search.experience);
  if (state.search.skills) params.append('skill', state.search.skills);
  if (state.search.company) params.append('company', state.search.company);
  if (state.search.postedWithinDays) params.append('posted_within_days', state.search.postedWithinDays);
  if (state.search.hasSalary) params.append('has_salary', 'true');
  if (state.search.sortBy) params.append('sort_by', state.search.sortBy);

  params.append('verified_only', 'true');
  params.append('limit', state.search.limit);
  params.append('page', state.search.page);

  try {
    const res = await fetchWithAuth(`/api/opportunities?${params.toString()}`);
    if (!res.ok) throw new Error('Failed to load opportunities');

    const totalCount = parseInt(res.headers.get('X-Total-Count') || '0', 10);
    const totalPages = parseInt(res.headers.get('X-Total-Pages') || '1', 10);
    const currentPage = parseInt(res.headers.get('X-Page') || '1', 10);

    const items = await res.json();
    if (request !== opportunitiesRequest) return;
    if (state.search.page > Math.max(1, totalPages)) {
      state.search.page = Math.max(1, totalPages);
      return loadOpportunities({ silent });
    }
    state.search.total = totalCount;
    state.search.totalPages = totalPages;
    state.search.page = currentPage;
    state.currentOpportunities = Array.isArray(items) ? items : (items.items || []);

    const countNumEl = document.getElementById('results-count-num');
    if (countNumEl) countNumEl.textContent = totalCount;

    renderOpportunityCards(container, state.currentOpportunities);
    renderPagination();
  } catch (err) {
    if (request !== opportunitiesRequest || silent) return;
    console.error('Error loading opportunities:', err);
    container.innerHTML = `<div style="padding: 2rem; text-align: center; color: var(--danger);">Failed to load opportunities: ${escapeHtml(err.message)}</div>`;
  }
}

async function triggerFeedRefresh() {
  if (state.activeTab === 'home') await loadHomeFeeds();
  else if (state.activeTab === 'jobs') await loadOpportunities({ silent: true });
}

function renderOpportunityCards(container, items, showMatchScore = false) {
  if (!items || items.length === 0) {
    container.innerHTML = `
      <div style="background: var(--bg-surface); border: 1px solid var(--border-color); border-radius: var(--radius-lg); padding: 3rem 1.5rem; text-align: center;">
        <h3 style="font-size: 1.05rem; font-weight: 600; color: var(--text-primary); margin-bottom: 0.5rem;">No new verified opportunities match your profile right now.</h3>
        <p style="font-size: 0.875rem; color: var(--text-secondary); margin-bottom: 1.25rem;">Try adjusting search terms, clearing location filters, or refreshing recent postings.</p>
        <div style="display: flex; justify-content: center; gap: 0.75rem;">
          <button class="btn btn-secondary btn-sm" onclick="resetAllFilters()">Reset Filters</button>
          <button class="btn btn-outline btn-sm" onclick="triggerFeedRefresh()">Refresh listings</button>
        </div>
      </div>
    `;
    return;
  }

  const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

  container.innerHTML = items.map(opp => {
    const id = escapeHtml(opp.id);
    const isSaved = state.savedIds.has(opp.id);
    const company = opp.company && opp.company !== 'Unknown' ? opp.company : 'Company undisclosed';
    const initials = opp.company_initials || company.slice(0, 2).toUpperCase();
    const workMode = opp.work_mode || (opp.remote ? 'Remote' : '');
    const applyUrl = opp.application_url || opp.apply_url;
    const metadata = [
      opp.location !== 'Not Specified' ? opp.location : '',
      formatOpportunityType(opp.opportunity_type),
      workMode && !(opp.location || '').toLowerCase().includes(workMode.toLowerCase()) ? workMode : '',
      opp.stipend || opp.salary
    ].filter(Boolean);
    const posted = opp.posted_date ? new Date(opp.posted_date) : null;
    const deadline = opp.deadline ? new Date(opp.deadline) : null;
    const dates = [
      posted && !Number.isNaN(posted.valueOf()) ? `Posted ${dateFormat.format(posted)}` : '',
      deadline && !Number.isNaN(deadline.valueOf()) ? `Apply by ${dateFormat.format(deadline)}` : ''
    ].filter(Boolean);

    return `
      <article class="opp-card listing-row">
        <div class="listing-company-mark" aria-hidden="true">
          ${opp.company_logo ? `<img src="${escapeHtml(opp.company_logo)}" alt="" class="opp-logo-thumb" loading="lazy" decoding="async" onerror="this.hidden=true; this.nextElementSibling.hidden=false;">` : ''}
          <span class="opp-logo-fallback" ${opp.company_logo ? 'hidden' : ''}>${escapeHtml(initials)}</span>
        </div>
        <div class="listing-content">
          <div class="listing-company">
            <span>${escapeHtml(company)}</span>
            ${opp.verification_status === 'VERIFIED' ? '<span class="listing-verified">Verified</span>' : ''}
          </div>
          <h3><button type="button" class="listing-title" data-id="${id}" onclick="openDetailDrawer(this.dataset.id)">${escapeHtml(opp.title)}</button></h3>
          <ul class="listing-meta">${metadata.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul>
          ${showMatchScore && opp.match_score ? `<span class="listing-match">${Math.round(opp.match_score)}% match</span>` : ''}
        </div>
        <div class="listing-actions">
          <div class="listing-dates">${dates.map(value => `<span>${escapeHtml(value)}</span>`).join('')}</div>
          <div>
            <button class="btn btn-secondary btn-sm" type="button" data-id="${id}" onclick="toggleBookmark(this.dataset.id)" aria-pressed="${isSaved}">${isSaved ? 'Saved' : 'Save'}</button>
            ${applyUrl ? `<a href="${escapeHtml(applyUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">Apply <span aria-hidden="true">↗</span></a>` : ''}
          </div>
        </div>
      </article>`;
  }).join('');
}

function formatOpportunityType(typeStr) {
  if (!typeStr) return 'Internship';
  const clean = typeStr.toLowerCase();
  if (clean.includes('intern')) return 'Internship';
  if (clean.includes('full')) return 'Full-time';
  if (clean.includes('part')) return 'Part-time';
  if (clean.includes('apprentice')) return 'Apprenticeship';
  return typeStr.charAt(0).toUpperCase() + typeStr.slice(1);
}

function renderPagination() {
  const container = document.getElementById('pagination-buttons');
  const infoEl = document.getElementById('pagination-info');
  if (!container) return;

  const { page, totalPages, total, limit } = state.search;
  const startIdx = total === 0 ? 0 : (page - 1) * limit + 1;
  const endIdx = Math.min(total, page * limit);

  if (infoEl) {
    infoEl.textContent = `Showing ${startIdx} - ${endIdx} of ${total} opportunities`;
  }

  if (totalPages <= 1) {
    container.innerHTML = '';
    return;
  }

  let html = `
    <button class="page-btn" ${page <= 1 ? 'disabled' : ''} onclick="changePage(${page - 1})">&larr;</button>
  `;

  for (let i = 1; i <= totalPages; i++) {
    if (i === 1 || i === totalPages || (i >= page - 1 && i <= page + 1)) {
      html += `<button class="page-btn ${i === page ? 'active' : ''}" onclick="changePage(${i})">${i}</button>`;
    } else if (i === page - 2 || i === page + 2) {
      html += `<span style="padding: 0 0.25rem; color: var(--text-muted);">&hellip;</span>`;
    }
  }

  html += `
    <button class="page-btn" ${page >= totalPages ? 'disabled' : ''} onclick="changePage(${page + 1})">&rarr;</button>
  `;

  container.innerHTML = html;
}

function changePage(newPage) {
  if (newPage >= 1 && newPage <= state.search.totalPages) {
    state.search.page = newPage;
    loadOpportunities();
    window.scrollTo({ top: 150, behavior: 'smooth' });
  }
}

// ==========================================================================
// RECOMMENDED TAB
// ==========================================================================

async function loadRecommendations() {
  const container = document.getElementById('rec-cards-list');
  const minScoreSel = document.getElementById('rec-min-score');
  const minScore = minScoreSel ? minScoreSel.value : '40';

  if (!container) return;
  container.innerHTML = `<div style="padding: 2.5rem; text-align: center; color: var(--text-secondary);">Calculating personalized match ranking...</div>`;

  try {
    const res = await fetchWithAuth(`/api/matching/recommendations?min_score=${minScore}&limit=30`);
    if (!res.ok) throw new Error('Failed to retrieve recommendations');

    const recs = await res.json();
    state.currentRecommendations = Array.isArray(recs) ? recs : [];

    const mappedItems = state.currentRecommendations.map(r => ({
      id: r.opportunity_id || r.id,
      title: r.title,
      company: r.company,
      location: r.location,
      opportunity_type: r.opportunity_type,
      experience: r.experience,
      stipend: r.stipend,
      salary: r.salary,
      skills: r.matched_skills || [],
      apply_url: r.apply_url,
      verification_status: r.verification_status || 'VERIFIED',
      deadline: r.deadline,
      match_score: r.match_score,
      explanation: r.explanation,
      matched_skills: r.matched_skills,
      missing_skills: r.missing_skills
    }));

    if (mappedItems.length === 0) {
      container.innerHTML = `
        <div style="background: var(--bg-surface); border: 1px solid var(--border-color); border-radius: var(--radius-lg); padding: 3rem 1.5rem; text-align: center;">
          <h3 style="font-size: 1.1rem; font-weight: 600; color: var(--text-primary); margin-bottom: 0.5rem;">Improve your recommendations</h3>
          <p style="font-size: 0.875rem; color: var(--text-secondary); max-width: 480px; margin: 0 auto 1.5rem auto;">
            Complete your profile with your skills, education, and career preferences to receive more relevant opportunities matched to your goals.
          </p>
          <button class="btn btn-primary btn-sm" onclick="switchTab('profile')">Complete profile &rarr;</button>
        </div>
      `;
      return;
    }

    renderOpportunityCards(container, mappedItems, true);
  } catch (err) {
    console.error('Error loading recommendations:', err);
    container.innerHTML = `
      <div style="background: var(--bg-surface); border: 1px solid var(--border-color); border-radius: var(--radius-lg); padding: 3rem 1.5rem; text-align: center;">
        <h3 style="font-size: 1.1rem; font-weight: 600; color: var(--text-primary); margin-bottom: 0.5rem;">Improve your recommendations</h3>
        <p style="font-size: 0.875rem; color: var(--text-secondary); max-width: 480px; margin: 0 auto 1.5rem auto;">
          Complete your profile with your skills, education, and career preferences to receive more relevant opportunities.
        </p>
        <button class="btn btn-primary btn-sm" onclick="switchTab('profile')">Complete profile &rarr;</button>
      </div>
    `;
  }
}

// ==========================================================================
// SAVED OPPORTUNITIES & BOOKMARKING
// ==========================================================================

async function loadSavedIds() {
  if (!state.user) {
    state.savedIds.clear();
    updateSavedBadges();
    return;
  }
  const user = state.user;
  try {
    const res = await fetchWithAuth('/api/opportunities/saved/ids');
    if (res.ok) {
      const data = await res.json();
      if (state.user !== user) return;
      state.savedIds = new Set(data.saved_ids || []);
      updateSavedBadges();
    }
  } catch (e) {
    console.warn('Error loading saved IDs:', e);
  }
}

function updateSavedBadges() {
  const badge = document.getElementById('badge-saved-count');
  const countNum = document.getElementById('saved-count-num');
  if (badge) badge.textContent = state.savedIds.size;
  if (countNum) countNum.textContent = state.savedIds.size;
  document.querySelectorAll('.listing-actions button[data-id], #drawer-save-btn[data-id]').forEach(button => {
    const saved = state.savedIds.has(button.dataset.id);
    button.textContent = saved ? 'Saved' : 'Save';
    button.setAttribute('aria-pressed', String(saved));
  });
}

async function toggleBookmark(oppId) {
  if (!state.user) {
    showAuthModal('login');
    return;
  }
  const isSaved = state.savedIds.has(oppId);
  try {
    if (isSaved) {
      const res = await fetchWithAuth(`/api/opportunities/${oppId}/save`, { method: 'DELETE' });
      if (res.ok) {
        state.savedIds.delete(oppId);
        showToast('Removed from Saved.');
      } else {
        await safeApiResponse(res);
      }
    } else {
      const res = await fetchWithAuth(`/api/opportunities/${oppId}/save`, { method: 'POST' });
      if (res.ok) {
        state.savedIds.add(oppId);
        showToast('Saved to bookmarks.');
      } else {
        await safeApiResponse(res);
      }
    }
    updateSavedBadges();

    if (state.activeTab === 'saved') {
      await loadSavedOpportunities();
    }
  } catch (err) {
    showToast(err.message || 'Could not update this bookmark.');
  }
}

async function loadSavedOpportunities() {
  const user = state.user;
  const container = document.getElementById('saved-cards-list');
  if (!container) return;

  container.innerHTML = `<div style="padding: 2.5rem; text-align: center; color: var(--text-secondary);">Loading saved opportunities...</div>`;

  try {
    const res = await fetchWithAuth('/api/opportunities/saved');
    if (!res.ok) throw new Error('Failed to load saved opportunities');

    const items = await res.json();
    if (state.user !== user) return;
    const savedList = Array.isArray(items) ? items : [];

    state.savedIds = new Set(savedList.map(o => o.id));
    updateSavedBadges();

    if (savedList.length === 0) {
      container.innerHTML = `
        <div style="background: var(--bg-surface); border: 1px solid var(--border-color); border-radius: var(--radius-lg); padding: 3.5rem 1.5rem; text-align: center;">
          <h3 style="font-size: 1.1rem; font-weight: 600; color: var(--text-primary); margin-bottom: 0.5rem;">No saved opportunities yet.</h3>
          <p style="font-size: 0.875rem; color: var(--text-secondary); margin-bottom: 1.5rem;">Bookmark interesting internships and jobs to review and apply to later.</p>
          <button class="btn btn-primary btn-sm" onclick="switchTab('jobs')">Explore opportunities &rarr;</button>
        </div>
      `;
      return;
    }

    renderOpportunityCards(container, savedList);
  } catch (err) {
    console.error('Error loading saved opportunities:', err);
    container.innerHTML = `<div style="padding: 2rem; text-align: center; color: var(--danger);">Failed to load saved opportunities: ${escapeHtml(err.message)}</div>`;
  }
}

// ==========================================================================
// JOB DETAILS SLIDE-OVER DRAWER
// ==========================================================================

async function openDetailDrawer(oppId) {
  const overlay = document.getElementById('details-drawer-overlay');
  const drawer = document.getElementById('details-drawer');
  if (!drawer) return;

  let opp = state.currentOpportunities.find(o => o.id === oppId) ||
            state.currentRecommendations.find(o => (o.opportunity_id || o.id) === oppId);

  if (!opp) {
    try {
      const res = await fetchWithAuth(`/api/opportunities/${oppId}`);
      if (res.ok) opp = await res.json();
    } catch (e) {
      console.warn('Error fetching opportunity detail:', e);
    }
  }

  if (!opp) {
    showToast('Opportunity details not available or expired.');
    return;
  }

  state.activeDetailOpp = opp;

  document.getElementById('drawer-opp-title').textContent = opp.title || 'Opportunity Title';
  const drawerCompanyEl = document.getElementById('drawer-opp-company');
  const dCompany = opp.company || 'Not specified';
  const dInitials = opp.company_initials || (dCompany !== 'Not specified' ? dCompany.substring(0, 2).toUpperCase() : 'IP');
  drawerCompanyEl.innerHTML = `
    <span style="display: inline-flex; align-items: center; gap: 0.5rem; margin-top: 0.25rem;">
      ${opp.company_logo ? `<img src="${escapeHtml(opp.company_logo)}" alt="${escapeHtml(dCompany)}" class="opp-logo-thumb" style="width: 24px; height: 24px;" onerror="this.style.display='none';">` : ''}
      <span>${escapeHtml(dCompany)}</span>
    </span>
  `;

  const bodyEl = document.getElementById('drawer-opp-body');
  const skills = Array.isArray(opp.skills) ? opp.skills : [];
  const stipendOrSal = opp.stipend || opp.salary || 'Not Disclosed';
  const deadline = opp.deadline || 'Open / Ongoing';

  const sourceName = opp.source || 'Verified Partner Channel';
  const sourceUrl = opp.source_url || opp.link || opp.application_url || opp.apply_url || '';

  bodyEl.innerHTML = `
    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; background: var(--bg-page); border: 1px solid var(--border-color); border-radius: var(--radius-md); padding: 1rem; margin-bottom: 1.25rem;">
      <div>
        <span style="font-size: 0.72rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Location & Mode</span>
        <div style="font-size: 0.875rem; font-weight: 600; color: var(--text-primary); margin-top: 0.2rem;">${escapeHtml(opp.location || 'Not specified')} &bull; ${escapeHtml(opp.work_mode || (opp.remote ? 'Remote' : 'On-site'))}</div>
      </div>
      <div>
        <span style="font-size: 0.72rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Role Type</span>
        <div style="font-size: 0.875rem; font-weight: 600; color: var(--text-primary); margin-top: 0.2rem;">${escapeHtml(formatOpportunityType(opp.opportunity_type))}</div>
      </div>
      <div>
        <span style="font-size: 0.72rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Experience</span>
        <div style="font-size: 0.875rem; font-weight: 600; color: var(--text-primary); margin-top: 0.2rem;">${escapeHtml(opp.experience || 'Not specified')}</div>
      </div>
      <div>
        <span style="font-size: 0.72rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Stipend / Compensation</span>
        <div style="font-size: 0.875rem; font-weight: 600; color: #047857; margin-top: 0.2rem;">${escapeHtml(opp.stipend || opp.salary || 'Not disclosed')}</div>
      </div>
      <div>
        <span style="font-size: 0.72rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Application Deadline</span>
        <div style="font-size: 0.875rem; font-weight: 600; color: var(--text-primary); margin-top: 0.2rem;">${escapeHtml(opp.deadline || 'Not specified')}</div>
      </div>
      <div>
        <span style="font-size: 0.72rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Verification</span>
        <div style="font-size: 0.875rem; font-weight: 600; color: var(--success); margin-top: 0.2rem;">
          ${opp.verification_status === 'VERIFIED' ? 'Verified Opportunity' : (opp.verification_status === 'PENDING_REVIEW' ? 'Pending verification' : 'Source verified')}
        </div>
      </div>
      <div style="grid-column: span 2; border-top: 1px solid var(--border-color); padding-top: 0.5rem; margin-top: 0.25rem;">
        <span style="font-size: 0.72rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Source Attribution</span>
        <div style="font-size: 0.85rem; color: var(--text-secondary); margin-top: 0.15rem; display: flex; align-items: center; justify-content: space-between;">
          <span>${escapeHtml(sourceName)}</span>
          ${sourceUrl ? `<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer" style="color: var(--primary); text-decoration: none; font-size: 0.8125rem;">View Original Listing &rarr;</a>` : '<span style="color: var(--text-muted); font-size: 0.75rem;">Direct portal import</span>'}
        </div>
      </div>
    </div>

    <div style="margin-bottom: 1.25rem;">
      <h4 style="font-size: 0.8125rem; font-weight: 700; color: var(--text-primary); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem;">Skills &amp; Technologies</h4>
      <div class="opp-tags-row">
        ${skills.length > 0 ? skills.map(s => `<span class="opp-tag">${escapeHtml(s)}</span>`).join('') : '<span style="font-size: 0.8rem; color: var(--text-muted);">Not specified</span>'}
      </div>
    </div>

    <div style="margin-bottom: 1.25rem;">
      <h4 style="font-size: 0.8125rem; font-weight: 700; color: var(--text-primary); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem;">Eligibility</h4>
      <p style="font-size: 0.875rem; color: var(--text-secondary); line-height: 1.5;">${escapeHtml(opp.eligibility || 'Not specified')}</p>
    </div>

    <div>
      <h4 style="font-size: 0.8125rem; font-weight: 700; color: var(--text-primary); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem;">Role Overview</h4>
      <p style="font-size: 0.875rem; color: var(--text-secondary); line-height: 1.6; white-space: pre-line;">${escapeHtml(opp.description || 'Verified direct listing. Check official link for comprehensive job specifications.')}</p>
    </div>
  `;

  const saveBtn = document.getElementById('drawer-save-btn');
  if (saveBtn) {
    saveBtn.dataset.id = opp.id;
    const isSaved = state.savedIds.has(opp.id);
    saveBtn.textContent = isSaved ? 'Saved' : 'Save';
    saveBtn.setAttribute('aria-pressed', String(isSaved));
  }

  const applyLink = document.getElementById('drawer-apply-link');
  if (applyLink) {
    applyLink.href = opp.application_url || opp.apply_url || '#';
  }

  if (overlay) overlay.classList.add('active');
  drawer.classList.add('active');
  document.body.style.overflow = 'hidden';
}

function closeDetailsDrawer() {
  const overlay = document.getElementById('details-drawer-overlay');
  const drawer = document.getElementById('details-drawer');
  if (overlay) overlay.classList.remove('active');
  if (drawer) drawer.classList.remove('active');
  document.body.style.overflow = '';
}

function toggleSaveCurrentDrawer() {
  if (state.activeDetailOpp) {
    toggleBookmark(state.activeDetailOpp.id);
  }
}

// ==========================================================================
// MOBILE FILTER DRAWER
// ==========================================================================

function openFilterDrawer() {
  const overlay = document.getElementById('filter-drawer-overlay');
  const drawer = document.getElementById('filter-drawer');
  const content = document.getElementById('mobile-filter-drawer-content');
  const sidebar = document.getElementById('opps-sidebar');

  if (content && sidebar) {
    content.innerHTML = sidebar.innerHTML;
  }

  if (overlay) overlay.classList.add('active');
  if (drawer) drawer.classList.add('active');
  document.body.style.overflow = 'hidden';
}

function closeFilterDrawer() {
  const overlay = document.getElementById('filter-drawer-overlay');
  const drawer = document.getElementById('filter-drawer');
  if (overlay) overlay.classList.remove('active');
  if (drawer) drawer.classList.remove('active');
  document.body.style.overflow = '';
}

// ==========================================================================
// MATCH EXPLANATION MODAL (CLEAN & MINIMAL AI INSIGHTS)
// ==========================================================================

async function openMatchExplainModal(oppId = null) {
  const targetId = oppId || state.activeDetailOpp?.id;
  if (!targetId) return;

  const modal = document.getElementById('match-modal');
  const body = document.getElementById('match-modal-content');
  if (!modal || !body) return;

  body.innerHTML = `<div style="padding: 2rem; text-align: center; color: var(--text-secondary);">Calculating profile match reasons...</div>`;
  modal.style.display = 'flex';

  try {
    const res = await fetchWithAuth(`/api/matching/insights/${targetId}`);
    if (!res.ok) throw new Error('Could not calculate insights');
    const data = await res.json();

    const matched = data.matched_skills || [];
    const missing = data.missing_skills || [];
    const score = Math.round(data.match_score || 0);

    body.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; background: var(--bg-subtle); padding: 1.25rem; border-radius: var(--radius-md); border: 1px solid var(--border-color); margin-bottom: 1rem;">
        <div>
          <span style="font-size: 0.75rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Match Score</span>
          <h3 style="font-size: 1.75rem; font-weight: 700; color: var(--primary);">${score}%</h3>
        </div>
        <div style="font-size: 0.85rem; color: var(--text-secondary); text-align: right;">
          <span>✓ Technical Skills Evaluated</span><br>
          <span>✓ Degree &amp; Major Requirements Met</span>
        </div>
      </div>

      <div style="margin-bottom: 1rem;">
        <h4 style="font-size: 0.85rem; font-weight: 700; color: var(--text-primary); text-transform: uppercase; margin-bottom: 0.35rem;">Why this fits you:</h4>
        <p style="font-size: 0.875rem; color: var(--text-secondary); line-height: 1.5;">${escapeHtml(data.explanation || 'Matches your declared skills and career preferences.')}</p>
      </div>

      <div style="margin-bottom: 1rem;">
        <h4 style="font-size: 0.85rem; font-weight: 700; color: var(--success-text); text-transform: uppercase; margin-bottom: 0.35rem;">Matched Skills (${matched.length})</h4>
        <div class="opp-tags-row">
          ${matched.length > 0 ? matched.map(s => `<span class="opp-tag" style="background: var(--success-bg); color: var(--success-text); border-color: var(--success-border);">✓ ${escapeHtml(s)}</span>`).join('') : '<span style="font-size: 0.8rem; color: var(--text-muted);">None matched yet</span>'}
        </div>
      </div>

      <div>
        <h4 style="font-size: 0.85rem; font-weight: 700; color: var(--warning-text); text-transform: uppercase; margin-bottom: 0.35rem;">Skill Gap / Missing (${missing.length})</h4>
        <div class="opp-tags-row">
          ${missing.length > 0 ? missing.map(s => `<span class="opp-tag" style="background: var(--warning-bg); color: var(--warning-text); border-color: var(--warning-border);">+ ${escapeHtml(s)}</span>`).join('') : '<span style="font-size: 0.8rem; color: var(--text-muted);">No major missing skills!</span>'}
        </div>
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<div style="padding: 1.5rem; text-align: center; color: var(--danger);">Failed to load match insights: ${escapeHtml(err.message)}</div>`;
  }
}

function closeMatchModal() {
  const modal = document.getElementById('match-modal');
  if (modal) modal.style.display = 'none';
}

// ==========================================================================
// APPLICATION TRACKER
// ==========================================================================

async function loadApplications() {
  const user = state.user;
  const tbody = document.getElementById('applications-table-body');
  const countBadge = document.getElementById('badge-apps-count');
  if (!tbody) return;

  tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; padding: 2rem; color: var(--text-secondary);">Loading tracked applications...</td></tr>`;

  try {
    const res = await fetchWithAuth('/api/applications');
    if (!res.ok) throw new Error('Failed to load applications');

    const apps = await res.json();
    if (state.user !== user) return;
    const appList = Array.isArray(apps) ? apps : [];

    if (countBadge) countBadge.textContent = appList.length;

    if (appList.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6" style="text-align: center; padding: 3rem; color: var(--text-secondary);">
            No tracked applications yet. Click "+ Log New Application" to record an application.
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = appList.map(app => `
      <tr>
        <td><strong>${escapeHtml(app.company || 'Unknown')}</strong></td>
        <td>${escapeHtml(app.role || 'Role')}</td>
        <td>
          <select class="select-dropdown" aria-label="Application status" data-app-id="${escapeHtml(app.id)}" style="padding: 0.2rem 0.5rem; font-size: 0.75rem;" onchange="updateAppStatus(this.dataset.appId, this.value)">
            <option value="Saved" ${app.status === 'Saved' ? 'selected' : ''}>Saved</option>
            <option value="Applied" ${app.status === 'Applied' ? 'selected' : ''}>Applied</option>
            <option value="Under Review" ${app.status === 'Under Review' ? 'selected' : ''}>Under Review</option>
            <option value="Interview" ${app.status === 'Interview' || app.status === 'Interviewing' ? 'selected' : ''}>Interview</option>
            <option value="Offer" ${app.status === 'Offer' || app.status === 'Offered' ? 'selected' : ''}>Offer</option>
            <option value="Rejected" ${app.status === 'Rejected' ? 'selected' : ''}>Rejected</option>
            <option value="Withdrawn" ${app.status === 'Withdrawn' ? 'selected' : ''}>Withdrawn</option>
          </select>
        </td>
        <td>${escapeHtml(app.applied_date || 'Recent')}</td>
        <td><span style="color: var(--text-secondary);">${escapeHtml(app.notes || '-')}</span></td>
        <td>
          <button class="btn btn-sm btn-secondary" data-app-id="${escapeHtml(app.id)}" onclick="deleteApplication(this.dataset.appId)" style="color: var(--danger);">Delete</button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; padding: 2rem; color: var(--danger);">Failed to load applications: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function openAddAppModal() {
  const modal = document.getElementById('add-app-modal');
  if (modal) modal.style.display = 'flex';
}

function closeAddAppModal() {
  const modal = document.getElementById('add-app-modal');
  if (modal) modal.style.display = 'none';
}

async function handleAddAppSubmit(event) {
  event.preventDefault();
  const company = document.getElementById('app-company').value.trim();
  const role = document.getElementById('app-role').value.trim();
  const statusVal = document.getElementById('app-status').value;
  const notes = document.getElementById('app-notes').value.trim();

  try {
    const res = await fetchWithAuth('/api/applications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company, role, status: statusVal, notes })
    });

    await safeApiResponse(res);
    document.getElementById('add-app-form').reset();
    closeAddAppModal();
    showToast('Application logged successfully.');
    if (state.activeTab === 'applications') loadApplications();
  } catch (err) {
    showToast('Error: ' + err.message);
  }
}

async function updateAppStatus(appId, newStatus) {
  try {
    const res = await fetchWithAuth(`/api/applications/${appId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });
    await safeApiResponse(res);
    showToast("Application status updated.");
  } catch (e) {
    showToast(e.message || 'Could not update status.');
    await loadApplications();
  }
}

async function deleteApplication(appId) {
  if (!confirm('Remove this application record?')) return;
  try {
    const res = await fetchWithAuth(`/api/applications/${appId}`, { method: 'DELETE' });
    await safeApiResponse(res);
    showToast('Application removed.');
    await loadApplications();
  } catch (e) {
    showToast(e.message || 'Could not remove application.');
  }
}

// ==========================================================================
// STUDENT PROFILE & RESUME
// ==========================================================================

async function loadProfile() {
  const user = state.user;
  try {
    const res = await fetchWithAuth('/api/student');
    if (!res.ok) return;

    const stud = await res.json();
    if (state.user !== user) return;
    document.getElementById('prof-name').value = stud.name || '';
    document.getElementById('prof-email').value = stud.email || state.user?.email || '';
    document.getElementById('prof-phone').value = stud.phone || '';
    document.getElementById('prof-bio').value = stud.bio || '';
    document.getElementById('prof-education').value = stud.education || '';
    document.getElementById('prof-branch').value = stud.branch || '';
    document.getElementById('prof-grad-year').value = stud.graduation_year || 2026;
    document.getElementById('prof-cgpa').value = stud.cgpa ?? '';
    document.getElementById('prof-skills').value = Array.isArray(stud.skills) ? stud.skills.join(', ') : '';
    document.getElementById('prof-projects').value = Array.isArray(stud.projects) ? stud.projects.join(', ') : '';
    document.getElementById('prof-certs').value = Array.isArray(stud.certifications) ? stud.certifications.join(', ') : '';
    document.getElementById('prof-roles').value = Array.isArray(stud.preferred_roles) ? stud.preferred_roles.join(', ') : '';
    document.getElementById('prof-locations').value = Array.isArray(stud.preferred_locations) ? stud.preferred_locations.join(', ') : '';
    document.getElementById('prof-remote').checked = (stud.remote_preference !== false);

    // Calculate completeness
    let filledCount = 0;
    const fields = [stud.name, stud.email, stud.education, stud.branch, stud.graduation_year, stud.cgpa, stud.skills?.length >= 3, stud.preferred_roles?.length, stud.preferred_locations?.length, stud.projects?.length || stud.experience?.length, stud.bio];
    fields.forEach(f => { if (f) filledCount++; });
    const scorePct = Math.round((filledCount / fields.length) * 100);

    const compText = document.getElementById('prof-completeness-text');
    const compBar = document.getElementById('prof-completeness-bar');
    if (compText) compText.textContent = `${scorePct}%`;
    if (compBar) compBar.style.width = `${scorePct}%`;
  } catch (e) {
    console.warn('Error loading student profile:', e);
  }
}

async function handleProfileSave(event) {
  event.preventDefault();
  const name = document.getElementById('prof-name').value.trim();
  const phone = document.getElementById('prof-phone').value.trim();
  const bio = document.getElementById('prof-bio').value.trim();
  const education = document.getElementById('prof-education').value.trim();
  const branch = document.getElementById('prof-branch').value.trim();
  const gradYear = parseInt(document.getElementById('prof-grad-year').value, 10) || 2026;
  const grade = document.getElementById('prof-cgpa').value.trim();
  const cgpa = grade ? Number(grade) : null;
  if (grade && (!Number.isFinite(cgpa) || cgpa < 0 || cgpa > 10)) {
    showToast('Enter a CGPA between 0 and 10.');
    document.getElementById('prof-cgpa').focus();
    return;
  }
  const skills = document.getElementById('prof-skills').value.split(',').map(s => s.trim()).filter(Boolean);
  const projects = document.getElementById('prof-projects').value.split(',').map(s => s.trim()).filter(Boolean);
  const certs = document.getElementById('prof-certs').value.split(',').map(s => s.trim()).filter(Boolean);
  const roles = document.getElementById('prof-roles').value.split(',').map(s => s.trim()).filter(Boolean);
  const locations = document.getElementById('prof-locations').value.split(',').map(s => s.trim()).filter(Boolean);
  const remote = document.getElementById('prof-remote').checked;

  try {
    const res = await fetchWithAuth('/api/student', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        phone,
        bio,
        education,
        branch,
        graduation_year: gradYear,
        cgpa,
        skills,
        projects,
        certifications: certs,
        preferred_roles: roles,
        preferred_locations: locations,
        remote_preference: remote
      })
    });

    await safeApiResponse(res);

    if (state.user) {
      state.user.name = name;
      updateUserInterface();
    }

    showToast('Profile updated successfully.');
    await loadProfile();
  } catch (err) {
    showToast('Error: ' + err.message);
  }
}

async function uploadResume(event) {
  const fileInput = document.getElementById('resume-file-input');
  const statusEl = document.getElementById('resume-upload-status');
  const uploadBtn = event?.currentTarget;

  if (!fileInput || !fileInput.files || fileInput.files.length === 0) {
    showToast('Please select a PDF file.');
    return;
  }

  const file = fileInput.files[0];
  if (file.size === 0 || file.size > 10 * 1024 * 1024) {
    showToast('Choose a PDF larger than zero bytes and no larger than 10 MB.');
    return;
  }
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('Only PDF files are supported.');
    return;
  }

  if (statusEl) {
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Uploading & parsing PDF...';
  }
  if (uploadBtn) uploadBtn.disabled = true;

  const formData = new FormData();
  formData.append('file', file);

  try {
    const res = await fetchWithAuth('/api/student/resume', {
      method: 'POST',
      body: formData
    });

    const data = await safeApiResponse(res);

    _extractedProfileCache = data.extracted_data || {};

    if (statusEl) {
      statusEl.style.color = '#10b981';
      const skillsCount = _extractedProfileCache.skills?.length || 0;
      statusEl.textContent = `✓ Resume processed successfully (${skillsCount} skills extracted). Review details below.`;
    }

    // Populate the Review Profile Modal so the user can inspect/edit
    if (document.getElementById('rev-name')) {
      document.getElementById('rev-name').value = _extractedProfileCache.name || state.user?.name || '';
      document.getElementById('rev-email').value = _extractedProfileCache.email || state.user?.email || '';
      document.getElementById('rev-phone').value = _extractedProfileCache.phone || '';

      const edu = (_extractedProfileCache.education && _extractedProfileCache.education[0]) || {};
      document.getElementById('rev-college').value = edu.college || '';
      document.getElementById('rev-degree').value = edu.degree || '';
      document.getElementById('rev-branch').value = edu.branch || '';
      document.getElementById('rev-grad-year').value = edu.graduation_year || '';

      const skills = _extractedProfileCache.skills || [];
      document.getElementById('rev-skills').value = skills.join(', ');

      const projects = _extractedProfileCache.projects || [];
      document.getElementById('rev-projects').value = projects.join(', ');

      const roles = _extractedProfileCache.preferred_roles || [];
      document.getElementById('rev-roles').value = roles.join(', ');

      const reviewModal = document.getElementById('resume-review-modal');
      if (reviewModal) reviewModal.style.display = 'flex';
    }

    showToast('Resume uploaded & parsed successfully!');
    await loadProfile();
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = '#ef4444';
      statusEl.textContent = `❌ ${err.message}`;
    }
    showToast('Upload error: ' + err.message);
  } finally {
    if (uploadBtn) uploadBtn.disabled = false;
  }
}

// ==========================================================================
// ADMIN OPERATIONS HUB
// ==========================================================================

// ==========================================================================
// ADMIN OPERATIONS HUB (SIMPLIFIED 6 TABS)
// ==========================================================================

function switchAdminSection(secId) {
  // Normalize legacy tab names if called
  if (secId === 'overview') secId = 'dashboard';
  if (secId === 'opportunities') secId = 'jobs';
  
  state.adminSection = secId;
  document.querySelectorAll('.admin-section').forEach(el => el.style.display = 'none');
  const target = document.getElementById(`admin-sec-${secId}`);
  if (target) target.style.display = 'block';

  document.querySelectorAll('.admin-subnav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === secId);
  });

  if (secId === 'dashboard') loadAdminDashboard();
  else if (secId === 'users') loadAdminUsers(1);
  else if (secId === 'applications') loadAdminApplications(1);
  else if (secId === 'jobs') loadAdminOpportunities();
  else if (secId === 'sources') loadAdminSources();
  else if (secId === 'sync') loadAdminSyncStatus();
  else if (secId === 'verification') loadAdminVerificationQueue();
  else if (secId === 'analytics') loadAdminAnalytics();
  else if (secId === 'health') loadAdminHealth();
}

async function loadAdminDashboard() {
  try {
    const res = await fetchWithAuth('/api/admin/dashboard');
    const data = await safeApiResponse(res);
    const metrics = data.metrics || data;

    const setMetric = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val !== undefined ? val : 0;
    };

    setMetric('adm-metric-total', metrics.total_opportunities || metrics.total_jobs);
    setMetric('adm-metric-pending-approval', metrics.pending_approval !== undefined ? metrics.pending_approval : metrics.pending_review);
    setMetric('adm-metric-approved', metrics.approved);
    setMetric('adm-metric-verified', metrics.verified || metrics.verified_jobs);
    setMetric('adm-metric-needs-review', metrics.needs_review !== undefined ? metrics.needs_review : metrics.pending_review);
    setMetric('adm-metric-unknown-company', metrics.unknown_company);
    setMetric('adm-metric-duplicate-candidates', metrics.duplicate_candidates);
    setMetric('adm-metric-sources-active', metrics.sources_active !== undefined ? metrics.sources_active : metrics.active_sources);
    setMetric('adm-metric-sources-failed', metrics.sources_failed !== undefined ? metrics.sources_failed : metrics.failed_sources);
    setMetric('adm-metric-student-users', metrics.student_users !== undefined ? metrics.student_users : 0);
    setMetric('adm-metric-total-users', metrics.total_users);
    setMetric('adm-metric-active-users', metrics.active_users);
    setMetric('adm-metric-total-apps', metrics.total_applications);
    setMetric('adm-metric-pending-apps', metrics.pending_applications);

    // Populate Recently Registered Users table
    const recentUsers = data.recent_users || [];
    const userTbody = document.getElementById('admin-recent-users-body');
    if (userTbody) {
      if (recentUsers.length === 0) {
        userTbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 1.5rem; color: var(--text-secondary);">No registered users in database.</td></tr>`;
      } else {
        userTbody.innerHTML = recentUsers.map(u => `
          <tr>
            <td><strong>${escapeHtml(u.name || u.email.split('@')[0])}</strong></td>
            <td>${escapeHtml(u.email)}</td>
            <td><span class="role-tag ${u.role === 'ADMIN' ? 'admin' : ''}">${escapeHtml(u.role)}</span></td>
            <td>${escapeHtml(u.college || 'N/A')} - ${escapeHtml(u.branch || 'N/A')}</td>
            <td>${escapeHtml(u.graduation_year || '-')}</td>
            <td><span style="font-weight: 600;">${u.applications_count || 0}</span> apps</td>
            <td>${escapeHtml((u.created_at || '').substring(0, 10))}</td>
          </tr>
        `).join('');
      }
    }

    // Populate recent activity table
    const recent = data.recent_opportunities || [];
    const tbody = document.getElementById('admin-recent-opps-body');
    if (tbody) {
      if (recent.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--text-secondary);">No recent opportunities logged.</td></tr>`;
      } else {
        tbody.innerHTML = recent.map(o => `
          <tr>
            <td><strong>${escapeHtml(o.title)}</strong></td>
            <td>${escapeHtml(o.company)}</td>
            <td>${escapeHtml(o.source)}</td>
            <td><span class="badge-status ${o.status === 'active' ? 'active' : ''}">${escapeHtml(o.status)}</span></td>
            <td><span class="badge-status ${(o.verification_status || '').toLowerCase()}">${escapeHtml(o.verification_status || 'UNVERIFIED')}</span></td>
            <td>${escapeHtml(getHostname(o.application_url || o.apply_url))}</td>
            <td>${escapeHtml((o.created_at || '').substring(0, 10))}</td>
          </tr>
        `).join('');
      }
    }
  } catch (e) {
    const message = `Could not load the admin dashboard. ${e.message}`;
    for (const id of ['admin-recent-users-body', 'admin-recent-opps-body']) {
      const table = document.getElementById(id);
      if (table) table.innerHTML = `<tr><td colspan="7" role="alert">${escapeHtml(message)}</td></tr>`;
    }
  }
}

async function loadAdminSources() {
  const tbody = document.getElementById('admin-sources-table-body');
  if (!tbody) return;

  tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--text-secondary);">Loading registered sources...</td></tr>`;

  try {
    const res = await fetchWithAuth('/api/admin/sources');
    if (!res.ok) throw new Error('Failed to load sources');

    const data = await res.json();
    const sources = data.sources || [];

    if (sources.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--text-secondary);">No registered sources found. Click "+ Add Source" to add one.</td></tr>`;
      return;
    }

    // Exact Clean 7-Column Table: Source | Type | Status | Jobs | Last Run | Error | Actions
    tbody.innerHTML = sources.map(s => {
      const rawStatus = (s.status || (s.active ? 'ACTIVE' : 'PAUSED')).toUpperCase();
      let statusBadge = '';
      if (rawStatus === 'ACTIVE') {
        statusBadge = `<span class="badge-status active">Active</span>`;
      } else if (rawStatus === 'RUNNING') {
        statusBadge = `<span class="badge-status running" style="background:#e0f2fe;color:#0369a1;border:1px solid #7dd3fc;font-weight:600;">Running...</span>`;
      } else if (rawStatus === 'SUCCESS') {
        statusBadge = `<span class="badge-status active" style="background:#f0fdf4;color:#15803d;border:1px solid #86efac;font-weight:600;">Success</span>`;
      } else if (rawStatus === 'FAILED' || rawStatus === 'ERROR') {
        statusBadge = `<span class="badge-status failed" style="background:#fef2f2;color:#b91c1c;border:1px solid #fca5a5;font-weight:600;">Failed</span>`;
      } else if (rawStatus === 'DISABLED') {
        statusBadge = `<span class="badge-status paused" style="background:#f3f4f6;color:#6b7280;border:1px solid #d1d5db;">Disabled</span>`;
      } else {
        statusBadge = `<span class="badge-status paused">Paused</span>`;
      }

      const isPaused = rawStatus === 'PAUSED' || rawStatus === 'DISABLED';
      const lastRun = s.last_run_at || s.last_ingested_at || s.last_ingestion;
      const lastErr = s.last_error ? escapeHtml(s.last_error) : '';
      const errDisplay = lastErr 
        ? `<span style="color:var(--danger);font-size:0.8rem;font-weight:500;" title="${lastErr}">${escapeHtml(lastErr.length > 25 ? lastErr.substring(0, 22) + '...' : lastErr)}</span>` 
        : `<span style="color:var(--text-secondary);font-size:0.8rem;">None</span>`;
      const targetVal = s.configuration?.url || s.configuration?.channel_username || s.configuration?.channel || '';
      const collectedCount = s.items_collected !== undefined ? s.items_collected : (s.items_count || 0);
      const approvedCount = s.items_approved !== undefined ? s.items_approved : 0;
      const rejectedCount = s.items_rejected !== undefined ? s.items_rejected : 0;
      const verifiedCount = s.items_verified !== undefined ? s.items_verified : (s.items_accepted !== undefined ? s.items_accepted : 0);
      const failuresCount = s.consecutive_failures !== undefined ? s.consecutive_failures : 0;

      return `
        <tr>
          <td><strong>${escapeHtml(s.name)}</strong></td>
          <td><span class="role-tag">${escapeHtml(s.source_type || s.type)}</span></td>
          <td style="max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(targetVal)}">
            <span style="font-size: 0.8rem; color: var(--text-secondary); font-family: monospace;">${escapeHtml(targetVal || 'Built-in')}</span>
          </td>
          <td>${statusBadge}</td>
          <td>${escapeHtml((lastRun || '').substring(0, 16).replace('T', ' ') || 'Never')}</td>
          <td><strong>${collectedCount}</strong></td>
          <td><span style="color:#059669; font-weight:600;">${approvedCount}</span></td>
          <td><span style="color:#dc2626;">${rejectedCount}</span></td>
          <td><span style="color:#2563eb; font-weight:600;">${verifiedCount}</span></td>
          <td>${failuresCount > 0 ? `<span style="color:#dc2626; font-weight:700;">${failuresCount}</span>` : '0'}</td>
          <td>${errDisplay}</td>
          <td>
            <div style="display: flex; gap: 0.35rem; flex-wrap: wrap;">
              <button class="btn btn-sm btn-primary" onclick="triggerIngestionSource('${s.id}')" style="font-weight:600; padding:0.25rem 0.6rem;">⚡ SYNC NOW</button>
              <button class="btn btn-sm ${isPaused ? 'btn-primary' : 'btn-outline'}" onclick="toggleSourceStatus('${s.id}')">${isPaused ? 'Resume' : 'Pause'}</button>
              <button class="btn btn-sm btn-secondary" onclick="openEditSourceModal('${s.id}', '${escapeHtml(s.name)}', '${escapeHtml(rawStatus)}', '${escapeHtml(targetVal)}')">Edit</button>
              <button class="btn btn-sm btn-danger" onclick="deleteSource('${s.id}')">Delete</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 2rem; color: var(--danger);">Failed: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function toggleSourceStatus(sourceId) {
  try {
    const res = await fetchWithAuth(`/api/admin/sources/${sourceId}/toggle`, { method: 'POST' });
    if (res.ok) {
      showToast('Source status toggled.');
      loadAdminSources();
    } else {
      const err = await res.json();
      showToast('Error: ' + (err.message || err.detail));
    }
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

async function deleteSource(sourceId) {
  if (!confirm('Are you sure you want to delete this source?')) return;
  try {
    const res = await fetchWithAuth(`/api/admin/sources/${sourceId}`, { method: 'DELETE' });
    if (res.ok) {
      showToast('Source deleted successfully.');
      loadAdminSources();
    } else {
      const err = await res.json();
      showToast('Error: ' + (err.message || err.detail));
    }
  } catch (e) {
    showToast('Error deleting source: ' + e.message);
  }
}

function openEditSourceModal(id, name, status, target) {
  const modal = document.getElementById('edit-source-modal');
  if (!modal) return;
  document.getElementById('edit-src-id').value = id;
  document.getElementById('edit-src-name').value = name || '';
  document.getElementById('edit-src-status').value = status || 'ACTIVE';
  document.getElementById('edit-src-target').value = target || '';
  modal.style.display = 'flex';
}

function closeEditSourceModal() {
  const modal = document.getElementById('edit-source-modal');
  if (modal) modal.style.display = 'none';
}

async function handleEditSourceSubmit(event) {
  event.preventDefault();
  const id = document.getElementById('edit-src-id').value;
  const name = document.getElementById('edit-src-name').value.trim();
  const status = document.getElementById('edit-src-status').value;
  const target = document.getElementById('edit-src-target').value.trim();

  try {
    const res = await fetchWithAuth(`/api/admin/sources/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        status,
        configuration: target ? { url: target } : {}
      })
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.detail || 'Failed to update source');
    }
    closeEditSourceModal();
    showToast('Source updated successfully.');
    loadAdminSources();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

// ==========================================================================
// LINKEDIN SOURCE MANAGEMENT (AUTHORIZED API & IMPORTS)
// ==========================================================================

async function loadAdminLinkedIn() {
  const banner = document.getElementById('linkedin-status-banner');
  const statusEl = document.getElementById('linkedin-metric-status');
  const lastImportEl = document.getElementById('linkedin-metric-last-import');
  const importedEl = document.getElementById('linkedin-metric-imported');
  const acceptedEl = document.getElementById('linkedin-metric-accepted');
  const rejectedEl = document.getElementById('linkedin-metric-rejected');
  const duplicatesEl = document.getElementById('linkedin-metric-duplicates');

  if (!banner) return;

  banner.innerHTML = `<div style="text-align: center; color: var(--text-secondary);">Checking LinkedIn connection status...</div>`;

  try {
    const res = await fetchWithAuth('/api/admin/linkedin/status');
    if (!res.ok) throw new Error('Failed to load LinkedIn source status');
    const data = await res.json();

    const isConnected = data.api_available && data.connection_status === 'CONNECTED';
    if (isConnected) {
      banner.innerHTML = `
        <div style="display: flex; align-items: center; gap: 1rem;">
          <div style="font-size: 2rem;">✅</div>
          <div>
            <div style="font-weight: 700; font-size: 1.05rem; color: var(--success);">LinkedIn Partner API: Connected</div>
            <div style="font-size: 0.85rem; color: var(--text-secondary); margin-top: 0.2rem;">
              Direct authorized API synchronization is available. Client ID: ${escapeHtml(data.client_id || 'Configured')}
            </div>
          </div>
        </div>
      `;
      if (statusEl) {
        statusEl.textContent = 'CONNECTED';
        statusEl.style.color = 'var(--success)';
      }
    } else {
      banner.innerHTML = `
        <div style="display: flex; align-items: center; gap: 1rem;">
          <div style="font-size: 2rem;">ℹ️</div>
          <div>
            <div style="font-weight: 700; font-size: 1.05rem; color: var(--warning);">Authorized import required</div>
            <div style="font-size: 0.85rem; color: var(--text-secondary); margin-top: 0.2rem;">
              LinkedIn API credentials are not configured. To preserve platform compliance and integrity, unauthorized web scraping and browser automation are strictly prohibited. Please import authorized CSV or JSON exports below.
            </div>
          </div>
        </div>
      `;
      if (statusEl) {
        statusEl.textContent = 'Authorized import required';
        statusEl.style.color = 'var(--warning)';
      }
    }

    if (lastImportEl) lastImportEl.textContent = (data.last_import || '').substring(0, 16).replace('T', ' ') || 'Never';
    if (importedEl) importedEl.textContent = data.total_imported || 0;
    if (acceptedEl) acceptedEl.textContent = data.accepted || 0;
    if (rejectedEl) rejectedEl.textContent = data.rejected || 0;
    if (duplicatesEl) duplicatesEl.textContent = data.duplicates || 0;
  } catch (err) {
    banner.innerHTML = `<div style="color: var(--danger);">Failed to load LinkedIn status: ${escapeHtml(err.message)}</div>`;
  }
}

async function handleLinkedInImport() {
  const fileInput = document.getElementById('linkedin-file-input');
  const textInput = document.getElementById('linkedin-text-input');
  const spinner = document.getElementById('linkedin-import-spinner');
  const resultDiv = document.getElementById('linkedin-import-result');
  const btn = document.getElementById('btn-linkedin-import');

  let content = textInput ? textInput.value.trim() : '';
  let filename = '';

  if (fileInput && fileInput.files && fileInput.files.length > 0) {
    const file = fileInput.files[0];
    filename = file.name;
    try {
      content = await file.text();
    } catch (e) {
      showToast('Failed to read file: ' + e.message);
      return;
    }
  }

  if (!content) {
    showToast('Please upload a CSV/JSON file or paste content.');
    return;
  }

  if (spinner) spinner.style.display = 'inline-block';
  if (btn) btn.disabled = true;
  if (resultDiv) resultDiv.style.display = 'none';

  try {
    const payload = {};
    if (filename.endsWith('.json') || content.startsWith('[') || content.startsWith('{')) {
      try {
        payload.json_content = JSON.parse(content);
      } catch (e) {
        payload.csv_content = content;
      }
    } else {
      payload.csv_content = content;
    }

    const res = await fetchWithAuth('/api/admin/linkedin/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok || data.status === 'error') {
      throw new Error(data.message || 'Import failed');
    }

    if (resultDiv) {
      resultDiv.style.display = 'block';
      resultDiv.innerHTML = `
        <div style="padding: 1rem; border-radius: var(--radius-md); background: var(--bg-page); border: 1px solid var(--border-color);">
          <h4 style="font-weight: 700; color: var(--success); margin-bottom: 0.5rem;">Import Successful</h4>
          <p style="font-size: 0.85rem; margin: 0.25rem 0;">Processed: <strong>${data.total_processed}</strong> records</p>
          <p style="font-size: 0.85rem; margin: 0.25rem 0; color: var(--success);">Accepted: <strong>${data.accepted}</strong> (held in PENDING_REVIEW for safety)</p>
          <p style="font-size: 0.85rem; margin: 0.25rem 0; color: var(--danger);">Rejected: <strong>${data.rejected}</strong></p>
          <p style="font-size: 0.85rem; margin: 0.25rem 0; color: var(--warning);">Duplicates: <strong>${data.duplicates}</strong></p>
          ${(data.sample_rejected || []).length > 0 ? `
            <div style="margin-top: 0.5rem; font-size: 0.8rem; color: var(--danger);">
              <strong>Rejection samples:</strong>
              <ul style="margin: 0.25rem 0 0 1rem; padding: 0;">
                ${data.sample_rejected.slice(0, 5).map(r => `<li>${escapeHtml(r.title || r.company || 'Listing')}: ${escapeHtml(r.reason)}</li>`).join('')}
              </ul>
            </div>
          ` : ''}
        </div>
      `;
    }

    showToast(`Imported ${data.accepted} LinkedIn listings.`);
    loadAdminLinkedIn();
    loadAdminDashboard();
  } catch (err) {
    if (resultDiv) {
      resultDiv.style.display = 'block';
      resultDiv.innerHTML = `<div style="padding: 1rem; color: var(--danger); background: #fff4f4; border-radius: var(--radius-md); border: 1px solid #ffd6d6;">Error: ${escapeHtml(err.message)}</div>`;
    }
    showToast('Import error: ' + err.message);
  } finally {
    if (spinner) spinner.style.display = 'none';
    if (btn) btn.disabled = false;
  }
}

function clearLinkedInImportForm() {
  const fileInput = document.getElementById('linkedin-file-input');
  const textInput = document.getElementById('linkedin-text-input');
  const resultDiv = document.getElementById('linkedin-import-result');
  if (fileInput) fileInput.value = '';
  if (textInput) textInput.value = '';
  if (resultDiv) resultDiv.style.display = 'none';
}

// ==========================================================================
// IMPORT OPPORTUNITIES WORKFLOW (PREVIEW & CONFIRM)
// ==========================================================================

let cachedImportPreview = null;

async function handleImportPreview() {
  const srcName = document.getElementById('import-source-name').value.trim() || 'Authorized Batch Import';
  const srcType = document.getElementById('import-source-type').value;
  const fileInput = document.getElementById('import-file-input');
  const textInput = document.getElementById('import-raw-content');
  const spinner = document.getElementById('import-preview-spinner');
  const container = document.getElementById('import-preview-container');
  const confirmResult = document.getElementById('import-confirm-result');

  if (confirmResult) confirmResult.style.display = 'none';

  let content = textInput ? textInput.value.trim() : '';
  let filename = '';

  if (fileInput && fileInput.files && fileInput.files.length > 0) {
    const file = fileInput.files[0];
    filename = file.name;
    try {
      content = await file.text();
    } catch (e) {
      showToast('Error reading file: ' + e.message);
      return;
    }
  }

  if (!content) {
    showToast('Please upload a file or paste content to preview.');
    return;
  }

  if (spinner) spinner.style.display = 'inline-block';

  try {
    const res = await fetchWithAuth('/api/admin/import/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: content,
        source_name: srcName,
        source_type: srcType,
        filename: filename
      })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Validation preview failed');

    cachedImportPreview = data;

    // Populate metric cards
    document.getElementById('prev-metric-total').textContent = data.total || 0;
    document.getElementById('prev-metric-valid').textContent = data.valid_count || 0;
    document.getElementById('prev-metric-rejected').textContent = data.rejected_count || 0;
    document.getElementById('prev-metric-duplicates').textContent = data.duplicates_count || 0;

    // Populate rejection summary
    const rejSummary = document.getElementById('prev-rejection-summary');
    const rejList = document.getElementById('prev-rejection-list');
    if (rejSummary && rejList) {
      const reasons = data.rejection_reasons || {};
      const entries = Object.entries(reasons);
      if (entries.length > 0) {
        rejList.innerHTML = entries.map(([r, c]) => `<li><strong>${escapeHtml(r)}</strong>: ${c} listings</li>`).join('');
        rejSummary.style.display = 'block';
      } else {
        rejSummary.style.display = 'none';
      }
    }

    // Populate preview table
    const tbody = document.getElementById('import-preview-table-body');
    if (tbody) {
      const items = data.items || [];
      tbody.innerHTML = items.map((item, idx) => `
        <tr>
          <td>${idx + 1}</td>
          <td><strong>${escapeHtml(item.title || '(Untitled)')}</strong></td>
          <td>${escapeHtml(item.company || '(Unknown)')}</td>
          <td>${escapeHtml(item.location || 'Remote')}</td>
          <td>${escapeHtml(item.opportunity_type || 'internship')}</td>
          <td><span style="font-size: 0.75rem;">${escapeHtml(getHostname(item.apply_url))}</span></td>
          <td>
            <span class="badge-status ${item.is_valid ? 'verified' : (item.is_duplicate ? 'paused' : 'rejected')}">
              ${item.is_valid ? 'VALID' : (item.is_duplicate ? 'DUPLICATE' : 'REJECTED')}
            </span>
          </td>
          <td>
            <span style="font-size: 0.8rem; color: ${item.is_valid ? 'var(--success)' : 'var(--danger)'};">
              ${escapeHtml(item.rejection_reason || (item.is_duplicate ? 'Duplicate of existing opportunity' : (item.classification?.job_category || 'Genuine Job')))}
            </span>
          </td>
        </tr>
      `).join('');
    }

    if (container) container.style.display = 'block';
    showToast(`Preview loaded: ${data.valid_count} valid, ${data.rejected_count} rejected.`);
  } catch (err) {
    showToast('Preview error: ' + err.message);
  } finally {
    if (spinner) spinner.style.display = 'none';
  }
}

async function handleImportConfirm() {
  if (!cachedImportPreview || !cachedImportPreview.items) {
    showToast('Please validate and preview content before confirming.');
    return;
  }

  const validItems = cachedImportPreview.items.filter(i => i.is_valid);
  if (validItems.length === 0) {
    showToast('No valid opportunities to ingest.');
    return;
  }

  const srcName = cachedImportPreview.source_name || document.getElementById('import-source-name').value.trim() || 'Authorized Batch Import';
  const srcType = cachedImportPreview.source_type || document.getElementById('import-source-type').value;

  const btn = document.getElementById('btn-import-confirm');
  if (btn) btn.disabled = true;

  try {
    const rawRecords = validItems.map(i => i.raw_data || {
      title: i.title,
      company: i.company,
      location: i.location,
      opportunity_type: i.opportunity_type,
      apply_url: i.apply_url,
      description: i.description
    });

    const res = await fetchWithAuth('/api/admin/import/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_name: srcName,
        source_type: srcType,
        records: rawRecords
      })
    });

    const data = await res.json();
    if (!res.ok || data.status === 'error') {
      throw new Error(data.message || 'Confirmation failed');
    }

    const confirmResult = document.getElementById('import-confirm-result');
    if (confirmResult) {
      confirmResult.style.display = 'block';
      confirmResult.innerHTML = `
        <div style="padding: 1.25rem; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: var(--radius-md); margin-top: 1rem;">
          <h4 style="color: var(--success); font-weight: 700; margin-bottom: 0.5rem;">Batch Ingestion Complete!</h4>
          <p style="margin: 0.25rem 0; font-size: 0.875rem;">Successfully ingested: <strong>${data.accepted || 0}</strong> opportunities.</p>
          <p style="margin: 0.25rem 0; font-size: 0.875rem; color: var(--text-secondary);">Held in Verification Queue: <strong>${data.held_in_review || data.accepted || 0}</strong> listings (awaiting admin review).</p>
        </div>
      `;
    }

    showToast(`Successfully ingested ${data.accepted} opportunities!`);
    loadAdminSources();
    loadAdminDashboard();
  } catch (err) {
    showToast('Confirmation error: ' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function clearImportForm() {
  const fileInput = document.getElementById('import-file-input');
  const textInput = document.getElementById('import-raw-content');
  const container = document.getElementById('import-preview-container');
  const resultDiv = document.getElementById('import-confirm-result');
  if (fileInput) fileInput.value = '';
  if (textInput) textInput.value = '';
  if (container) container.style.display = 'none';
  if (resultDiv) resultDiv.style.display = 'none';
  cachedImportPreview = null;
}

function openAddSourceModal() {
  const modal = document.getElementById('add-source-modal');
  if (modal) modal.style.display = 'flex';
}

function closeAddSourceModal() {
  const modal = document.getElementById('add-source-modal');
  if (modal) modal.style.display = 'none';
}

function toggleSourceTypeFields() {
  const typeVal = document.getElementById('src-type').value;
  const urlGroup = document.getElementById('src-url-group');
  const tgGroup = document.getElementById('src-telegram-group');
  const fileGroup = document.getElementById('src-file-group');

  if (tgGroup) tgGroup.style.display = (typeVal === 'TELEGRAM') ? 'block' : 'none';
  if (fileGroup) fileGroup.style.display = (['CSV', 'JSON', 'LINKEDIN_IMPORT'].includes(typeVal)) ? 'block' : 'none';
  if (urlGroup) urlGroup.style.display = (['ATS', 'COMPANY_CAREERS', 'EMPLOYER', 'COLLEGE', 'RSS_FEED', 'JSON_FEED', 'UNSTOP', 'WHATSAPP', 'YC', 'WELLFOUND', 'INTERNSHALA'].includes(typeVal)) ? 'block' : 'none';
}

async function handleAddSource(event) {
  event.preventDefault();
  const name = document.getElementById('src-name').value.trim();
  const type = document.getElementById('src-type').value;

  try {
    if (type === 'TELEGRAM') {
      const handle = document.getElementById('src-channel-username').value.trim();
      const res = await fetchWithAuth('/api/admin/sources/telegram/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel_name: name, channel_username: handle })
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.detail || 'Validation failed for Telegram channel');
      }
    } else if (['CSV', 'JSON', 'LINKEDIN_IMPORT'].includes(type)) {
      const fileInput = document.getElementById('src-file-input');
      const textInput = document.getElementById('src-raw-content');
      let content = textInput ? textInput.value.trim() : '';

      if (fileInput && fileInput.files && fileInput.files.length > 0) {
        try {
          content = await fileInput.files[0].text();
        } catch (e) {
          throw new Error('Failed to read uploaded file: ' + e.message);
        }
      }

      // Map to backend SourceType
      let mappedType = type === 'LINKEDIN_IMPORT' ? 'LINKEDIN_AUTHORIZED' : type;

      const res = await fetchWithAuth('/api/admin/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          type: mappedType,
          configuration: content ? { raw_data: content } : {}
        })
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.detail || 'Failed to create source');
      }
    } else {
      // ATS, COMPANY_CAREERS, RSS_FEED, JSON_FEED, UNSTOP, WHATSAPP, YC, WELLFOUND, INTERNSHALA, EMPLOYER, COLLEGE
      const url = document.getElementById('src-url').value.trim();
      let mappedType = type;
      if (type === 'ATS') mappedType = 'ATS_PUBLIC_FEED';
      else if (type === 'EMPLOYER') mappedType = 'EMPLOYER_SUBMISSION';
      else if (type === 'COLLEGE') mappedType = 'COLLEGE_SUBMISSION';

      const res = await fetchWithAuth('/api/admin/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          type: mappedType,
          configuration: url ? { url } : {}
        })
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.detail || 'Failed to create source');
      }
    }

    closeAddSourceModal();
    showToast(`Source '${name}' added successfully.`);
    loadAdminSources();
    loadAdminDashboard();
  } catch (err) {
    showToast('Error: ' + err.message);
  }
}

let adminOppPageState = {
  page: 1,
  limit: 50,
  total: 0,
  totalPages: 1,
  quickFilter: 'all'
};

async function loadAdminOpportunities(page = 1) {
  const tbody = document.getElementById('admin-opportunities-table-body');
  if (!tbody) return;

  adminOppPageState.page = page;
  tbody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 2rem; color: var(--text-secondary);">Loading opportunities pipeline...</td></tr>`;

  const searchInput = document.getElementById('admin-opps-search');
  const approvalFilter = document.getElementById('admin-opps-approval-filter');
  const verifFilter = document.getElementById('admin-opps-verif-filter');
  const sourceFilter = document.getElementById('admin-opps-source-filter');

  const query = searchInput ? searchInput.value.trim() : '';
  let approvalStatus = approvalFilter ? approvalFilter.value : '';
  let verifStatus = verifFilter ? verifFilter.value : '';
  let source = sourceFilter ? sourceFilter.value : '';

  let unknownCompany = false;
  let lowConfidence = false;
  let duplicateCandidates = false;
  let newlyCollected = false;

  // Apply quick filter overrides if active
  if (adminOppPageState.quickFilter === 'newly_collected') newlyCollected = true;
  else if (adminOppPageState.quickFilter === 'pending') approvalStatus = 'pending';
  else if (adminOppPageState.quickFilter === 'approved') approvalStatus = 'approved';
  else if (adminOppPageState.quickFilter === 'rejected') approvalStatus = 'rejected';
  else if (adminOppPageState.quickFilter === 'unverified') verifStatus = 'unverified';
  else if (adminOppPageState.quickFilter === 'verified') verifStatus = 'verified';
  else if (adminOppPageState.quickFilter === 'needs_review') verifStatus = 'needs_review';
  else if (adminOppPageState.quickFilter === 'unknown_company') unknownCompany = true;
  else if (adminOppPageState.quickFilter === 'low_confidence') lowConfidence = true;
  else if (adminOppPageState.quickFilter === 'duplicate_candidates') duplicateCandidates = true;

  try {
    const params = new URLSearchParams({
      page: String(page),
      limit: String(adminOppPageState.limit),
      sort_by: 'newest'
    });
    if (query) params.append('q', query);
    if (approvalStatus) params.append('approval_status', approvalStatus);
    if (verifStatus) params.append('verification_status', verifStatus);
    if (source) params.append('source', source);
    if (newlyCollected) params.append('newly_collected', 'true');
    if (unknownCompany) params.append('unknown_company', 'true');
    if (lowConfidence) params.append('low_confidence', 'true');
    if (duplicateCandidates) params.append('duplicate_candidates', 'true');
    params.append('format', 'paged');

    const res = await fetchWithAuth(`/api/admin/opportunities?${params.toString()}`);
    if (!res.ok) throw new Error('Failed to load opportunities');

    const data = await res.json();
    const items = data.items || [];
    adminOppPageState.total = data.total || 0;
    adminOppPageState.totalPages = data.total_pages || 1;

    // Update pagination info
    const infoEl = document.getElementById('admin-opps-pagination-info');
    if (infoEl) {
      infoEl.textContent = `Showing ${items.length} of ${adminOppPageState.total} opportunities (Page ${page} of ${adminOppPageState.totalPages})`;
    }

    const prevBtn = document.getElementById('btn-admin-opps-prev');
    const nextBtn = document.getElementById('btn-admin-opps-next');
    const pageInd = document.getElementById('admin-opps-page-indicator');
    if (prevBtn) prevBtn.disabled = page <= 1;
    if (nextBtn) nextBtn.disabled = page >= adminOppPageState.totalPages;
    if (pageInd) pageInd.textContent = `Page ${page} of ${adminOppPageState.totalPages}`;

    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 2rem; color: var(--text-secondary);">No opportunities match the selected criteria.</td></tr>`;
      return;
    }

    tbody.innerHTML = items.map(o => {
      const companyConf = o.company_confidence !== undefined && o.company_confidence !== null ? Number(o.company_confidence) : 1.0;
      const confPct = Math.round(companyConf * 100);
      let confBadgeColor = '#059669';
      if (confPct < 50) confBadgeColor = '#dc2626';
      else if (confPct < 75) confBadgeColor = '#d97706';

      const isUnknownCompany = !o.company || ['unknown', 'unknown company', 'n/a', 'na', 'not specified', 'company'].includes(o.company.toLowerCase().trim());
      const displayCompany = isUnknownCompany ? `<span style="color:#dc2626; font-weight:600;">⚠️ Unknown</span>` : `<strong>${escapeHtml(o.company)}</strong>`;

      const approvalBadge = o.approval_status === 'approved' 
        ? `<span class="badge-status active" style="background:#f0fdf4;color:#15803d;border:1px solid #86efac;">Approved</span>`
        : (o.approval_status === 'rejected'
          ? `<span class="badge-status failed" style="background:#fef2f2;color:#b91c1c;border:1px solid #fca5a5;">Rejected</span>`
          : `<span class="badge-status paused" style="background:#fffbeb;color:#b45309;border:1px solid #fde68a;">Pending</span>`);

      const vStatLower = (o.verification_status || 'unverified').toLowerCase();
      let verifBadge = `<span class="badge-status paused">Unverified</span>`;
      if (vStatLower === 'verified') verifBadge = `<span class="badge-status active" style="background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;">Verified</span>`;
      else if (vStatLower === 'pending_review' || vStatLower === 'needs_review') verifBadge = `<span class="badge-status paused" style="background:#fff7ed;color:#c2410c;border:1px solid #fed7aa;">Needs Review</span>`;
      else if (vStatLower === 'rejected') verifBadge = `<span class="badge-status failed" style="background:#fef2f2;color:#b91c1c;border:1px solid #fca5a5;">Rejected</span>`;

      const appUrl = o.application_url || o.apply_url || '';
      const srcUrl = o.source_url || '';

      const collectedDisplay = o.collected_date 
        ? escapeHtml(o.collected_date.substring(0, 16).replace('T', ' ')) 
        : (o.created_at ? escapeHtml(o.created_at.substring(0, 16).replace('T', ' ')) : '-');

      return `
        <tr>
          <td>
            ${displayCompany}
            ${o.normalized_company && o.normalized_company !== o.company ? `<div style="font-size:0.75rem;color:var(--text-muted);">Canon: ${escapeHtml(o.normalized_company)}</div>` : ''}
          </td>
          <td>
            <div style="font-weight:600; color:var(--text-primary);">${escapeHtml(o.title)}</div>
            <div style="font-size:0.75rem; color:var(--text-muted);">${escapeHtml(o.opportunity_type || 'internship')}</div>
          </td>
          <td><span style="font-size:0.85rem;">${escapeHtml(o.location || 'Remote')}</span></td>
          <td>
            <span class="source-badge">${escapeHtml(o.source || 'External')}</span>
            ${o.source_name ? `<div style="font-size:0.7rem;color:var(--text-muted);">${escapeHtml(o.source_name)}</div>` : ''}
          </td>
          <td>
            <div style="font-size:0.8rem;">${escapeHtml((o.posted_date || o.created_at || '').substring(0, 10) || '-')}</div>
            <div style="font-size:0.75rem;color:var(--text-muted);">Due: ${escapeHtml((o.deadline || '').substring(0, 10) || 'None')}</div>
          </td>
          <td>
            <span style="font-size:0.75rem; color:var(--text-secondary); font-family:monospace;">${collectedDisplay}</span>
          </td>
          <td>${approvalBadge}</td>
          <td>${verifBadge}</td>
          <td>
            <div style="display:flex; align-items:center; gap:0.35rem;">
              <span style="font-weight:700; font-size:0.85rem; color:${confBadgeColor};">${confPct}%</span>
            </div>
            ${o.company_evidence ? `<div style="font-size:0.7rem; color:var(--text-muted); max-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(o.company_evidence)}">${escapeHtml(o.company_evidence)}</div>` : ''}
          </td>
          <td>
            <div style="display:flex; flex-direction:column; gap:0.2rem; font-size:0.75rem;">
              ${appUrl ? `<a href="${escapeHtml(appUrl)}" target="_blank" rel="noopener" style="color:var(--primary); text-decoration:underline;">Apply Link</a>` : '<span style="color:var(--text-muted);">No apply URL</span>'}
              ${srcUrl ? `<a href="${escapeHtml(srcUrl)}" target="_blank" rel="noopener" style="color:var(--text-secondary); text-decoration:underline;">Source</a>` : ''}
            </div>
          </td>
          <td>
            <div style="display:flex; gap:0.25rem; flex-wrap:wrap; min-width:160px;">
              <button class="btn btn-sm btn-primary" style="padding:0.2rem 0.5rem; font-size:0.75rem; background:#059669; border-color:#059669;" onclick="approveOpportunitySingle('${o.id}')" title="Approve for public feed">Approve</button>
              <button class="btn btn-sm btn-primary" style="padding:0.2rem 0.5rem; font-size:0.75rem; background:#2563eb; border-color:#2563eb;" onclick="verifyOpportunitySingle('${o.id}')" title="Verify authenticity">Verify</button>
              <button class="btn btn-sm btn-outline" style="padding:0.2rem 0.5rem; font-size:0.75rem;" onclick="needsReviewOpportunitySingle('${o.id}')" title="Mark needs review">Review</button>
              <button class="btn btn-sm btn-danger" style="padding:0.2rem 0.5rem; font-size:0.75rem;" onclick="rejectOpportunitySingle('${o.id}')" title="Reject opportunity">Reject</button>
              <button class="btn btn-sm btn-secondary" style="padding:0.2rem 0.5rem; font-size:0.75rem;" onclick="openEditOpportunityModal('${o.id}', '${escapeHtml(o.title)}', '${escapeHtml(o.company)}', '${escapeHtml(o.location || '')}', '${escapeHtml(o.opportunity_type || 'internship')}', '${escapeHtml(o.stipend || '')}', '${escapeHtml(o.deadline || '')}', '${escapeHtml(appUrl)}')">Edit</button>
              ${srcUrl ? `<a href="${escapeHtml(srcUrl)}" target="_blank" rel="noopener" class="btn btn-sm btn-outline" style="padding:0.2rem 0.5rem; font-size:0.75rem;">Source</a>` : ''}
            </div>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 2rem; color: var(--danger);">Failed: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function changeAdminOppsPage(delta) {
  const target = adminOppPageState.page + delta;
  if (target >= 1 && target <= adminOppPageState.totalPages) {
    loadAdminOpportunities(target);
  }
}

function applyAdminOppQuickFilter(filterKey) {
  adminOppPageState.quickFilter = filterKey;
  document.querySelectorAll('.admin-filter-chip').forEach(el => el.classList.remove('active'));
  const activeBtn = document.getElementById(`chip-filter-${filterKey.replace(/_/g, '-')}`);
  if (activeBtn) activeBtn.classList.add('active');

  // Reset dropdowns to avoid conflict
  const appFilter = document.getElementById('admin-opps-approval-filter');
  const verFilter = document.getElementById('admin-opps-verif-filter');
  if (appFilter) appFilter.value = '';
  if (verFilter) verFilter.value = '';

  loadAdminOpportunities(1);
}

function resetAdminOppFilters() {
  adminOppPageState.quickFilter = 'all';
  document.querySelectorAll('.admin-filter-chip').forEach(el => el.classList.remove('active'));
  const allBtn = document.getElementById('chip-filter-all');
  if (allBtn) allBtn.classList.add('active');

  const sInput = document.getElementById('admin-opps-search');
  const aFilter = document.getElementById('admin-opps-approval-filter');
  const vFilter = document.getElementById('admin-opps-verif-filter');
  const srcFilter = document.getElementById('admin-opps-source-filter');

  if (sInput) sInput.value = '';
  if (aFilter) aFilter.value = '';
  if (vFilter) vFilter.value = '';
  if (srcFilter) srcFilter.value = '';

  loadAdminOpportunities(1);
}

// Single Action Handlers
async function approveOpportunitySingle(oppId) {
  try {
    const res = await fetchWithAuth(`/api/admin/opportunities/${oppId}/approve`, { method: 'POST' });
    const data = await safeApiResponse(res);
    if (data.status === 'error') throw new Error(data.message || 'Approval failed');
    showToast(data.message);
    loadAdminOpportunities(adminOppPageState.page);
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

async function verifyOpportunitySingle(oppId) {
  try {
    const res = await fetchWithAuth(`/api/admin/opportunities/${oppId}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'ADMIN_MANUAL_REVIEW', notes: 'Manually verified by admin' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.detail || 'Verification failed');
    showToast(data.message);
    loadAdminOpportunities(adminOppPageState.page);
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

async function needsReviewOpportunitySingle(oppId) {
  try {
    const res = await fetchWithAuth(`/api/admin/opportunities/${oppId}/needs-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'Flagged for review by admin' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.detail || 'Failed');
    showToast('Opportunity flagged for review.');
    loadAdminOpportunities(adminOppPageState.page);
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

async function rejectOpportunitySingle(oppId) {
  const reason = prompt('Reason for rejecting this opportunity:', 'Does not meet platform quality standards');
  if (reason === null) return;
  try {
    const res = await fetchWithAuth(`/api/admin/opportunities/${oppId}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: reason })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.detail || 'Rejection failed');
    showToast('Opportunity rejected.');
    loadAdminOpportunities(adminOppPageState.page);
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

// Bulk Modals & Handlers
async function openBulkApproveModal() {
  const modal = document.getElementById('bulk-approve-modal');
  const message = document.getElementById('bulk-approve-message');
  const button = document.getElementById('btn-confirm-bulk-approve');
  modal.style.display = 'flex';
  if (button.getAttribute('aria-busy') === 'true') return;
  button.disabled = true;
  button.textContent = 'Approve All';
  message.textContent = 'Loading pending opportunities?';

  try {
    const response = await fetchWithAuth('/api/admin/opportunities/eligibility?approval_only=true', {
      signal: AbortSignal.timeout(10000)
    });
    const { data } = await safeApiResponse(response);
    const pending = data.pending_count;
    message.textContent = pending
      ? `Check ${pending} pending opportunities for approval? Listings that fail publication checks will remain unpublished.`
      : 'There are no pending opportunities to approve.';
    button.disabled = pending === 0;
  } catch (error) {
    message.textContent = `Could not load pending opportunities. ${error.message}`;
  }
}

function closeBulkApproveModal() {
  const modal = document.getElementById('bulk-approve-modal');
  if (modal) modal.style.display = 'none';
}

async function executeBulkApprove() {
  const button = document.getElementById('btn-confirm-bulk-approve');
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Checking opportunities?';
  try {
    const response = await fetchWithAuth('/api/admin/opportunities/bulk-approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Bulk approved by administrator' }),
      signal: AbortSignal.timeout(120000)
    });
    const data = await safeApiResponse(response);
    closeBulkApproveModal();
    showToast(`Published ${data.approved_count} opportunities. ${data.held_count} held for review.`);
  } catch (error) {
    button.disabled = false;
    showToast(error.name === 'TimeoutError'
      ? 'Approval is taking longer than expected. Refresh the list to check its status.'
      : error.message);
  } finally {
    button.removeAttribute('aria-busy');
    button.textContent = 'Approve All';
    if (state.user?.role === 'ADMIN') {
      loadAdminOpportunities(1);
      loadAdminDashboard();
    }
  }
}

async function openBulkVerifyModal() {
  const modal = document.getElementById('bulk-verify-modal');
  const display = document.getElementById('bulk-verify-counts-display');
  const btn = document.getElementById('btn-confirm-bulk-verify');
  if (!modal) return;

  display.innerHTML = 'Analyzing verification eligibility across pending opportunities...';
  modal.style.display = 'flex';
  btn.disabled = true;

  try {
    const res = await fetchWithAuth('/api/admin/opportunities/eligibility');
    const data = await safeApiResponse(res);
    const counts = data.data || {};
    const pending = counts.total_pending || 0;
    const eligible = counts.eligible_for_verification || 0;
    const requiresReview = counts.require_review || 0;

    display.innerHTML = `
      <div style="display:grid; grid-template-columns: repeat(3, 1fr); gap:0.5rem; text-align:center;">
        <div style="background:#ffffff; padding:0.5rem; border-radius:4px; border:1px solid #e2e8f0;">
          <div style="font-size:0.75rem; color:var(--text-muted);">Pending</div>
          <div style="font-size:1.15rem; font-weight:700; color:#d97706;">${pending}</div>
        </div>
        <div style="background:#ffffff; padding:0.5rem; border-radius:4px; border:1px solid #e2e8f0;">
          <div style="font-size:0.75rem; color:var(--text-muted);">Eligible to Verify</div>
          <div style="font-size:1.15rem; font-weight:700; color:#2563eb;">${eligible}</div>
        </div>
        <div style="background:#ffffff; padding:0.5rem; border-radius:4px; border:1px solid #e2e8f0;">
          <div style="font-size:0.75rem; color:var(--text-muted);">Requires Review</div>
          <div style="font-size:1.15rem; font-weight:700; color:#dc2626;">${requiresReview}</div>
        </div>
      </div>
    `;
    btn.disabled = eligible === 0;
    btn.textContent = `Verify All ${eligible} Eligible`;
  } catch (e) {
    display.innerHTML = `<span style="color:var(--danger);">Failed to calculate eligibility: ${escapeHtml(e.message)}</span>`;
  }
}

function closeBulkVerifyModal() {
  const modal = document.getElementById('bulk-verify-modal');
  if (modal) modal.style.display = 'none';
}

async function executeBulkVerify() {
  try {
    const res = await fetchWithAuth('/api/admin/opportunities/bulk-verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Bulk verification gate execution' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Bulk verification failed');
    closeBulkVerifyModal();
    showToast(`Verified ${data.verified_count || 0} opportunities. ${data.needs_review_count || 0} held in needs_review.`);
    loadAdminOpportunities(1);
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

function openBulkRejectModal() {
  const modal = document.getElementById('bulk-reject-modal');
  if (modal) modal.style.display = 'flex';
}

function closeBulkRejectModal() {
  const modal = document.getElementById('bulk-reject-modal');
  if (modal) modal.style.display = 'none';
}

async function executeBulkReject() {
  const reasonInput = document.getElementById('bulk-reject-reason');
  const reason = reasonInput ? reasonInput.value.trim() : 'Bulk rejected by administrator';

  try {
    const res = await fetchWithAuth('/api/admin/opportunities/bulk-reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Bulk rejection failed');
    closeBulkRejectModal();
    showToast(`Rejected ${data.rejected_count || 0} opportunities.`);
    loadAdminOpportunities(1);
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

// Edit Opportunity Modal
function openEditOpportunityModal(id, title, company, location, type, stipend, deadline, applyUrl) {
  const modal = document.getElementById('edit-opportunity-modal');
  if (!modal) return;
  document.getElementById('edit-opp-id').value = id;
  document.getElementById('edit-opp-title').value = title || '';
  document.getElementById('edit-opp-company').value = company || '';
  document.getElementById('edit-opp-location').value = location || '';
  document.getElementById('edit-opp-type').value = type || 'internship';
  document.getElementById('edit-opp-stipend').value = stipend || '';
  document.getElementById('edit-opp-deadline').value = deadline || '';
  document.getElementById('edit-opp-apply-url').value = applyUrl || '';
  modal.style.display = 'flex';
}

function closeEditOpportunityModal() {
  const modal = document.getElementById('edit-opportunity-modal');
  if (modal) modal.style.display = 'none';
}

async function handleEditOpportunitySubmit(event) {
  event.preventDefault();
  const id = document.getElementById('edit-opp-id').value;
  const payload = {
    title: document.getElementById('edit-opp-title').value.trim(),
    company: document.getElementById('edit-opp-company').value.trim(),
    location: document.getElementById('edit-opp-location').value.trim(),
    opportunity_type: document.getElementById('edit-opp-type').value,
    stipend: document.getElementById('edit-opp-stipend').value.trim(),
    deadline: document.getElementById('edit-opp-deadline').value.trim(),
    apply_url: document.getElementById('edit-opp-apply-url').value.trim(),
  };

  try {
    const res = await fetchWithAuth(`/api/admin/opportunities/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'Failed to update opportunity');
    closeEditOpportunityModal();
    showToast('Opportunity updated successfully.');
    loadAdminOpportunities(adminOppPageState.page);
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

async function loadAdminVerificationQueue() {
  const tbody = document.getElementById('admin-verification-table-body');
  if (!tbody) return;

  const filterEl = document.getElementById('admin-verif-filter');
  const status = filterEl ? filterEl.value : 'PENDING_REVIEW';

  tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--text-secondary);">Loading verification queue...</td></tr>`;

  try {
    const res = await fetchWithAuth(`/api/admin/verification-queue?status=${status}&page=1&page_size=50`);
    if (!res.ok) throw new Error('Failed to load verification queue');

    const result = await res.json();
    const data = result.data || {};
    const items = data.items || [];

    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--text-secondary);">No opportunities found for filter '${escapeHtml(status)}'.</td></tr>`;
      return;
    }

    tbody.innerHTML = items.map(o => {
      const checks = typeof o.verification_checks === 'object' && o.verification_checks ? o.verification_checks : {};
      const checksSummary = Object.entries(checks).map(([k, v]) => `${k}: ${v}`).join(', ') || 'Standard';

      return `
        <tr>
          <td><strong>${escapeHtml(o.title)}</strong></td>
          <td>${escapeHtml(o.company)}</td>
          <td><span class="source-badge">${escapeHtml(o.source || 'External')}</span></td>
          <td><a href="${escapeHtml(o.apply_url || '#')}" target="_blank" rel="noopener" style="font-size: 0.8rem; color: var(--primary); text-decoration: underline;">${escapeHtml(getHostname(o.apply_url) || 'View Link')}</a></td>
          <td><span style="font-size: 0.75rem; color: var(--text-muted);">${escapeHtml(checksSummary)}</span></td>
          <td><span class="badge-status ${(o.verification_status || '').toLowerCase()}">${escapeHtml(o.verification_status || 'UNVERIFIED')}</span></td>
          <td>
            <div style="display: flex; gap: 0.35rem; align-items: center;">
              <button class="btn btn-sm btn-primary" style="padding: 0.2rem 0.6rem; font-size: 0.75rem;" onclick="verifyOpportunityAdmin('${o.id}')">Approve</button>
              <button class="btn btn-sm btn-danger" style="padding: 0.2rem 0.6rem; font-size: 0.75rem;" onclick="rejectOpportunityAdmin('${o.id}')">Reject</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--danger);">Failed: ${escapeHtml(err.message)}</td></tr>`;
  }
}

async function verifyOpportunityAdmin(oppId) {
  try {
    const res = await fetchWithAuth(`/api/admin/verify/${oppId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'ADMIN_MANUAL_REVIEW', notes: 'Reviewed by an administrator' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Verification failed');
    showToast(data.message);
    loadAdminVerificationQueue();
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

async function rejectOpportunityAdmin(oppId) {
  try {
    const res = await fetchWithAuth(`/api/admin/reject/${oppId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'ADMIN_REJECTED', notes: 'Rejected by admin operator' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Rejection failed');
    showToast('Opportunity marked as REJECTED.');
    loadAdminVerificationQueue();
    loadAdminDashboard();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

function openIngestionModal() {
  let modal = document.getElementById('ingestion-stage-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'ingestion-stage-modal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.65);backdrop-filter:blur(4px);z-index:9999;display:flex;align-items:center;justify-content:center;padding:1rem;';
    modal.innerHTML = `
      <div style="background:var(--bg-card,#fff);border-radius:12px;width:100%;max-width:540px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.25);overflow:hidden;border:1px solid var(--border-color,#e2e8f0);">
        <div style="padding:1.25rem 1.5rem;border-bottom:1px solid var(--border-color,#e2e8f0);display:flex;justify-content:space-between;align-items:center;background:var(--bg-card,#fff);">
          <div style="display:flex;align-items:center;gap:0.6rem;">
            <span style="font-size:1.2rem;">⚡</span>
            <h3 style="margin:0;font-size:1.1rem;font-weight:700;color:var(--text-primary,#0f172a);">Pipeline Execution</h3>
          </div>
          <button id="ingest-modal-close-btn" style="background:none;border:none;font-size:1.4rem;cursor:pointer;color:var(--text-secondary,#64748b);line-height:1;" aria-label="Close pipeline status" onclick="closeIngestionModal()">&times;</button>
        </div>
        <div id="ingest-modal-content" style="padding:1.5rem;">
          <!-- Stage indicator & results dynamically rendered -->
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  }
  modal.style.display = 'flex';
  return modal;
}

function closeIngestionModal() {
  const modal = document.getElementById('ingestion-stage-modal');
  if (modal) modal.style.display = 'none';
}

function renderIngestionStages(activeStep, errorMsg = null, results = null) {
  const container = document.getElementById('ingest-modal-content');
  if (!container) return;

  const steps = ['RUNNING', 'COMPLETE'];
  const activeIdx = steps.indexOf(activeStep);

  let stagesHtml = `
    <div style="display:flex;flex-direction:column;gap:0.6rem;margin-bottom:1.5rem;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:0.25rem;flex-wrap:wrap;">
  `;

  steps.forEach((step, idx) => {
    let color = '#94a3b8';
    let bg = '#f1f5f9';
    let icon = '○';

    if (errorMsg && idx === activeIdx) {
      color = '#ef4444';
      bg = '#fee2e2';
      icon = '✕';
    } else if (idx < activeIdx || activeStep === 'COMPLETE') {
      color = '#16a34a';
      bg = '#dcfce7';
      icon = '✓';
    } else if (idx === activeIdx) {
      color = '#0284c7';
      bg = '#e0f2fe';
      icon = '▶';
    }

    stagesHtml += `
      <div style="display:flex;align-items:center;gap:0.35rem;font-size:0.75rem;font-weight:700;padding:0.35rem 0.6rem;border-radius:6px;background:${bg};color:${color};">
        <span>${icon}</span>
        <span>${step}</span>
      </div>
    `;
    if (idx < steps.length - 1) {
      stagesHtml += `<span style="color:#cbd5e1;font-weight:700;">→</span>`;
    }
  });

  stagesHtml += `</div></div>`;

  if (errorMsg) {
    stagesHtml += `
      <div style="background:#fef2f2;border:1px solid #fca5a5;border-radius:8px;padding:1rem;color:#b91c1c;">
        <div style="font-weight:700;margin-bottom:0.25rem;">Sync status</div>
        <div style="font-size:0.875rem;">Reason: <strong>${escapeHtml(errorMsg)}</strong></div>
      </div>
      <div style="margin-top:1.25rem;text-align:right;">
        <button class="btn btn-sm btn-secondary" onclick="closeIngestionModal()">Close</button>
      </div>
    `;
    const closeBtn = document.getElementById('ingest-modal-close-btn');
    if (closeBtn) closeBtn.style.display = 'block';
  } else if (results) {
    stagesHtml += `
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:1rem;">
        <div style="font-weight:700;margin-bottom:0.75rem;color:#0f172a;border-bottom:1px solid #e2e8f0;padding-bottom:0.4rem;">
          Ingestion Breakdown
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.5rem 1rem;font-size:0.875rem;">
          <div>Found: <strong>${results.found !== undefined ? results.found : 0}</strong></div>
          <div>Parsed: <strong>${results.parsed !== undefined ? results.parsed : 0}</strong></div>
          <div>Rejected: <strong style="color:#ef4444;">${results.rejected !== undefined ? results.rejected : 0}</strong></div>
          <div>Duplicates: <strong>${results.duplicates !== undefined ? results.duplicates : 0}</strong></div>
          <div>Expired: <strong>${results.expired !== undefined ? results.expired : 0}</strong></div>
          <div>Pending: <strong style="color:#f59e0b;">${results.pending !== undefined ? results.pending : (results.pending_review || 0)}</strong></div>
          <div>Verified: <strong style="color:#16a34a;">${results.verified !== undefined ? results.verified : 0}</strong></div>
        </div>
      </div>
      <div style="margin-top:1.25rem;text-align:right;">
        <button class="btn btn-sm btn-primary" onclick="closeIngestionModal()">Done</button>
      </div>
    `;
    const closeBtn = document.getElementById('ingest-modal-close-btn');
    if (closeBtn) closeBtn.style.display = 'block';
  } else {
    stagesHtml += `
      <div style="display:flex;align-items:center;gap:0.75rem;padding:0.75rem;color:var(--text-secondary,#64748b);font-size:0.875rem;">
        <span style="display:inline-block;width:14px;height:14px;border:2px solid #38bdf8;border-top-color:transparent;border-radius:50%;animation:spin 0.8s linear infinite;"></span>
        <span role="status">Checking sources. You can close this window and keep working.</span>
      </div>
    `;
  }

  container.innerHTML = stagesHtml;
}

let ingestionRequestPending = false;

async function waitForIngestion(runId) {
  const deadline = Date.now() + 5 * 60 * 1000;
  let transientErrors = 0;
  while (Date.now() < deadline) {
    let status;
    try {
      const response = await fetchWithAuth('/api/opportunities/sync/admin-status', {
        cache: 'no-store',
        signal: AbortSignal.timeout(10000)
      });
      if ([502, 503, 504].includes(response.status) && transientErrors < 5) {
        transientErrors += 1;
        await new Promise(resolve => setTimeout(resolve, 3000));
        continue;
      }
      status = await safeApiResponse(response);
      transientErrors = 0;
    } catch (error) {
      const retryable = error.name === 'TimeoutError' || error.name === 'TypeError';
      if (retryable && transientErrors < 5) {
        transientErrors += 1;
        await new Promise(resolve => setTimeout(resolve, 3000));
        continue;
      }
      throw error;
    }
    const finished = status.run_history?.find(run => run.run_id === runId);
    if (finished) {
      return {
        status: finished.status,
        message: finished.error,
        report: status.run_history[0].run_id === runId ? status.last_run_result : finished
      };
    }
    if (!status.is_ingesting || status.run_id !== runId) {
      throw new Error('This run is no longer available. Check Ingestion & Sync for the latest status.');
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error('Stopped checking for updates. The sync may still be running. Check Ingestion & Sync for its status.');
}

function triggerIngestionAll() {
  return runIngestionRequest('/api/opportunities/refresh?background=true');
}

function triggerIngestionSource(sourceKey) {
  return runIngestionRequest(`/api/admin/sources/${encodeURIComponent(sourceKey)}/ingest`);
}

async function runIngestionRequest(url) {
  openIngestionModal();
  if (ingestionRequestPending) return;
  ingestionRequestPending = true;
  renderIngestionStages('RUNNING');

  try {
    const response = await fetchWithAuth(url, {
      method: 'POST',
      signal: AbortSignal.timeout(url.includes('background=true') ? 10000 : 120000)
    });
    const started = await safeApiResponse(response);
    const outcome = started.run_id ? await waitForIngestion(started.run_id) : started;
    if (!['success', 'partial'].includes(outcome.status)) {
      throw new Error(outcome.message || outcome.error || 'The sync did not complete.');
    }

    const report = outcome.report || {};
    renderIngestionStages('COMPLETE', null, {
      found: report.found ?? report.collected ?? 0,
      parsed: report.parsed ?? report.total_parsed ?? 0,
      rejected: report.rejected ?? 0,
      duplicates: report.duplicates ?? report.duplicates_removed ?? 0,
      expired: report.expired ?? 0,
      pending: report.pending ?? report.pending_review ?? 0,
      verified: report.verified ?? report.new_added ?? 0
    });
    showToast(outcome.status === 'partial' ? 'Sync finished with source errors.' : 'Source sync complete.');
  } catch (error) {
    const sessionExpired = !state.user;
    const message = sessionExpired
      ? 'Your session expired. Please sign in again.'
      : error.name === 'TimeoutError'
        ? 'The server took too long to respond. The sync may still be running.'
        : error.message || 'Could not check the sync status.';
    renderIngestionStages('RUNNING', message);
    showToast(message);
    if (sessionExpired) {
      closeIngestionModal();
      showAuthModal('login');
    }
  } finally {
    ingestionRequestPending = false;
    if (state.user?.role === 'ADMIN') {
      if (state.adminSection === 'sources') loadAdminSources();
      else if (state.adminSection === 'dashboard') loadAdminDashboard();
      else if (state.adminSection === 'sync') loadAdminSyncStatus();
    }
  }
}

let adminUsersState = { page: 1, totalPages: 1 };
let adminAppsState = { page: 1, totalPages: 1 };
let activeViewingUserDetails = null;

async function loadAdminUsers(page = 1) {
  const tbody = document.getElementById('admin-users-table-body');
  if (!tbody) return;

  adminUsersState.page = page;
  const q = document.getElementById('admin-users-search')?.value.trim() || '';
  const role = document.getElementById('admin-users-role-filter')?.value || '';
  const status = document.getElementById('admin-users-status-filter')?.value || '';

  tbody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 2rem; color: var(--text-secondary);">Loading platform users...</td></tr>`;

  try {
    const params = new URLSearchParams({
      page: page,
      page_size: 15,
      sort_by: 'created_at',
      sort_dir: 'desc'
    });
    if (q) params.append('q', q);
    if (role) params.append('role', role);
    if (status) params.append('status', status);

    const res = await fetchWithAuth(`/api/admin/users?${params.toString()}`);
    if (!res.ok) throw new Error('Failed to load users');

    const data = await res.json();
    const users = data.users || [];
    adminUsersState.totalPages = data.total_pages || 1;

    // Update pagination UI
    const infoEl = document.getElementById('admin-users-pagination-info');
    if (infoEl) infoEl.textContent = `Showing ${users.length} of ${data.total || 0} users`;

    const pageIndicator = document.getElementById('admin-users-page-indicator');
    if (pageIndicator) pageIndicator.textContent = `Page ${data.page || 1} of ${data.total_pages || 1}`;

    const prevBtn = document.getElementById('btn-admin-users-prev');
    const nextBtn = document.getElementById('btn-admin-users-next');
    if (prevBtn) prevBtn.disabled = (data.page <= 1);
    if (nextBtn) nextBtn.disabled = (data.page >= data.total_pages);

    if (users.length === 0) {
      tbody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 2rem; color: var(--text-muted);">No users found matching query.</td></tr>`;
      return;
    }

    tbody.innerHTML = users.map(u => `
      <tr>
        <td><strong>${escapeHtml(u.name || u.email.split('@')[0])}</strong></td>
        <td>${escapeHtml(u.email)}</td>
        <td><span class="role-tag ${u.role === 'ADMIN' ? 'admin' : ''}">${escapeHtml(u.role)}</span></td>
        <td>${escapeHtml(u.college || 'N/A')}</td>
        <td>${escapeHtml(u.branch || 'N/A')}</td>
        <td>${escapeHtml(u.graduation_year || '-')}</td>
        <td><span style="font-weight: 600;">${u.applications_count || 0}</span></td>
        <td>${escapeHtml((u.created_at || '').substring(0, 10))}</td>
        <td><span class="badge-status ${u.is_active ? 'active' : 'paused'}">${u.is_active ? 'Active' : 'Disabled'}</span></td>
        <td>
          <select class="select-dropdown" style="padding: 0.2rem 0.5rem; font-size: 0.75rem;" onchange="updateUserRole('${u.id}', this.value)">
            <option value="STUDENT" ${u.role === 'STUDENT' ? 'selected' : ''}>Student</option>
            <option value="ADMIN" ${u.role === 'ADMIN' ? 'selected' : ''}>Admin</option>
          </select>
        </td>
        <td>
          <button class="btn btn-sm btn-outline" style="padding: 0.2rem 0.6rem; font-size: 0.75rem;" onclick="openUserDetailsModal('${u.id}')">View</button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align: center; color: var(--danger); padding: 1.5rem;">Error: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function changeAdminUsersPage(delta) {
  const newPage = adminUsersState.page + delta;
  if (newPage >= 1 && newPage <= adminUsersState.totalPages) {
    loadAdminUsers(newPage);
  }
}

function resetAdminUserFilters() {
  const searchInput = document.getElementById('admin-users-search');
  const roleFilter = document.getElementById('admin-users-role-filter');
  const statusFilter = document.getElementById('admin-users-status-filter');
  if (searchInput) searchInput.value = '';
  if (roleFilter) roleFilter.value = '';
  if (statusFilter) statusFilter.value = '';
  loadAdminUsers(1);
}

async function updateUserRole(userId, newRole) {
  try {
    const res = await fetchWithAuth(`/api/admin/users/${userId}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: newRole })
    });
    const data = await res.json();
    if (res.ok && data.status === 'success') {
      showToast(`User role updated to ${newRole}`);
      loadAdminUsers(adminUsersState.page);
    } else {
      showToast(data.message || 'Failed to update user role');
    }
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

// User Details Modal Functions
async function openUserDetailsModal(userId) {
  const modal = document.getElementById('user-details-modal');
  const modalBody = document.getElementById('user-details-modal-body');
  if (!modal || !modalBody) return;

  modal.style.display = 'flex';
  modalBody.innerHTML = `<div style="text-align: center; padding: 3rem; color: var(--text-secondary);">Loading full user profile &amp; activity...</div>`;

  try {
    const res = await fetchWithAuth(`/api/admin/users/${userId}`);
    if (!res.ok) throw new Error('User details could not be loaded');

    const data = await res.json();
    activeViewingUserDetails = data;

    const u = data.user || {};
    const p = data.profile || {};

    const nameEl = document.getElementById('ud-modal-name');
    const emailEl = document.getElementById('ud-modal-email');
    const avatarEl = document.getElementById('ud-modal-avatar');
    if (nameEl) nameEl.textContent = p.name || u.email;
    if (emailEl) emailEl.textContent = `${u.email} • Role: ${u.role}`;
    if (avatarEl) avatarEl.textContent = (p.name || u.email).substring(0, 2).toUpperCase();

    const appsCountEl = document.getElementById('ud-count-apps');
    const savedCountEl = document.getElementById('ud-count-saved');
    if (appsCountEl) appsCountEl.textContent = (data.applications || []).length;
    if (savedCountEl) savedCountEl.textContent = (data.saved_opportunities || []).length;

    switchUserDetailTab('profile');
  } catch (err) {
    modalBody.innerHTML = `<div style="color: var(--danger); text-align: center; padding: 2rem;">Error: ${escapeHtml(err.message)}</div>`;
  }
}

function closeUserDetailsModal() {
  const modal = document.getElementById('user-details-modal');
  if (modal) modal.style.display = 'none';
  activeViewingUserDetails = null;
}

function switchUserDetailTab(tabName) {
  document.querySelectorAll('.ud-tab-btn').forEach(btn => btn.classList.remove('active'));
  const activeBtn = document.getElementById(`ud-tab-btn-${tabName}`);
  if (activeBtn) activeBtn.classList.add('active');

  const container = document.getElementById('user-details-modal-body');
  if (!container || !activeViewingUserDetails) return;

  const data = activeViewingUserDetails;
  const u = data.user || {};
  const p = data.profile || {};

  if (tabName === 'profile') {
    container.innerHTML = `
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem; margin-bottom: 1.25rem;">
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Full Name</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${escapeHtml(p.name || 'N/A')}</div>
        </div>
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Email Address</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${escapeHtml(u.email)}</div>
        </div>
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">College / Education</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${escapeHtml(p.education || 'N/A')}</div>
        </div>
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Branch / Major</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${escapeHtml(p.branch || 'N/A')}</div>
        </div>
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Graduation Year</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${escapeHtml(p.graduation_year || 'N/A')}</div>
        </div>
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">CGPA</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${p.cgpa !== null ? p.cgpa : 'N/A'}</div>
        </div>
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Phone</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${escapeHtml(p.phone || 'Not Stored')}</div>
        </div>
        <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Registered At</div>
          <div style="font-weight: 600; font-size: 1rem; margin-top: 0.25rem;">${escapeHtml((u.created_at || '').replace('T', ' ').substring(0, 16))}</div>
        </div>
      </div>
      <div style="background: var(--bg-page); padding: 1rem; border-radius: 8px; border: 1px solid var(--border-color);">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase; margin-bottom: 0.5rem;">Candidate Bio</div>
        <p style="margin: 0; font-size: 0.875rem; line-height: 1.5; color: var(--text-primary);">${escapeHtml(p.bio || 'No bio submitted yet.')}</p>
      </div>
    `;
  } else if (tabName === 'skills') {
    const skills = Array.isArray(p.skills) ? p.skills : [];
    const interests = Array.isArray(p.interests) ? p.interests : [];

    container.innerHTML = `
      <div style="margin-bottom: 1.5rem;">
        <h4 style="margin: 0 0 0.75rem 0; font-size: 0.95rem; font-weight: 600;">Technical Skills (${skills.length})</h4>
        <div style="display: flex; flex-wrap: wrap; gap: 0.5rem;">
          ${skills.length > 0 ? skills.map(s => `<span class="badge-status verified" style="font-size: 0.8rem; padding: 0.3rem 0.6rem;">${escapeHtml(s)}</span>`).join('') : '<span style="color: var(--text-muted); font-size: 0.85rem;">No skills stored</span>'}
        </div>
      </div>
      <div>
        <h4 style="margin: 0 0 0.75rem 0; font-size: 0.95rem; font-weight: 600;">Interests &amp; Specializations (${interests.length})</h4>
        <div style="display: flex; flex-wrap: wrap; gap: 0.5rem;">
          ${interests.length > 0 ? interests.map(i => `<span class="role-tag" style="font-size: 0.8rem;">${escapeHtml(i)}</span>`).join('') : '<span style="color: var(--text-muted); font-size: 0.85rem;">No interests specified</span>'}
        </div>
      </div>
    `;
  } else if (tabName === 'apps') {
    const apps = data.applications || [];
    if (apps.length === 0) {
      container.innerHTML = `<div style="text-align: center; color: var(--text-muted); padding: 2rem;">No applications submitted yet by this student.</div>`;
      return;
    }
    container.innerHTML = `
      <table class="admin-table">
        <thead>
          <tr>
            <th>Company</th>
            <th>Role</th>
            <th>Status</th>
            <th>Applied Date</th>
            <th>Notes</th>
          </tr>
        </thead>
        <tbody>
          ${apps.map(a => `
            <tr>
              <td><strong>${escapeHtml(a.company)}</strong></td>
              <td>${escapeHtml(a.role)}</td>
              <td><span class="badge-status ${a.status.toLowerCase()}">${escapeHtml(a.status)}</span></td>
              <td>${escapeHtml(a.applied_date || '-')}</td>
              <td style="font-size: 0.8rem; color: var(--text-secondary);">${escapeHtml(a.notes || '-')}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } else if (tabName === 'saved') {
    const saved = data.saved_opportunities || [];
    if (saved.length === 0) {
      container.innerHTML = `<div style="text-align: center; color: var(--text-muted); padding: 2rem;">No saved opportunities for this student.</div>`;
      return;
    }
    container.innerHTML = `
      <table class="admin-table">
        <thead>
          <tr>
            <th>Opportunity</th>
            <th>Company</th>
            <th>Location</th>
            <th>Status</th>
            <th>Saved At</th>
          </tr>
        </thead>
        <tbody>
          ${saved.map(s => `
            <tr>
              <td><strong>${escapeHtml(s.title)}</strong></td>
              <td>${escapeHtml(s.company)}</td>
              <td>${escapeHtml(s.location)}</td>
              <td><span class="badge-status active">${escapeHtml(s.status)}</span></td>
              <td>${escapeHtml((s.saved_at || '').substring(0, 10))}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } else if (tabName === 'activity') {
    const logs = data.activity || [];
    if (logs.length === 0) {
      container.innerHTML = `<div style="text-align: center; color: var(--text-muted); padding: 2rem;">No activity or audit logs logged for this user.</div>`;
      return;
    }
    container.innerHTML = `
      <table class="admin-table">
        <thead>
          <tr>
            <th>Event</th>
            <th>Timestamp</th>
            <th>IP Address</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          ${logs.map(l => `
            <tr>
              <td><span class="role-tag" style="font-size: 0.75rem;">${escapeHtml(l.event_type)}</span></td>
              <td style="font-size: 0.8rem;">${escapeHtml((l.created_at || '').replace('T', ' ').substring(0, 19))}</td>
              <td style="font-size: 0.8rem; font-family: monospace;">${escapeHtml(l.ip_address || '-')}</td>
              <td style="font-size: 0.8rem; color: var(--text-secondary);">${escapeHtml(JSON.stringify(l.details || {}))}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }
}

// Applications Management Section
async function loadAdminApplications(page = 1) {
  const tbody = document.getElementById('admin-applications-table-body');
  if (!tbody) return;

  adminAppsState.page = page;
  const q = document.getElementById('admin-apps-search')?.value.trim() || '';
  const status = document.getElementById('admin-apps-status-filter')?.value || '';

  tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--text-secondary);">Loading platform applications...</td></tr>`;

  try {
    const params = new URLSearchParams({
      page: page,
      page_size: 20
    });
    if (q) params.append('q', q);
    if (status) params.append('status', status);

    const res = await fetchWithAuth(`/api/admin/applications?${params.toString()}`);
    if (!res.ok) throw new Error('Failed to load applications');

    const data = await res.json();
    const apps = data.applications || [];
    adminAppsState.totalPages = data.total_pages || 1;

    const infoEl = document.getElementById('admin-apps-pagination-info');
    if (infoEl) infoEl.textContent = `Showing ${apps.length} of ${data.total || 0} applications`;

    const pageIndicator = document.getElementById('admin-apps-page-indicator');
    if (pageIndicator) pageIndicator.textContent = `Page ${data.page || 1} of ${data.total_pages || 1}`;

    const prevBtn = document.getElementById('btn-admin-apps-prev');
    const nextBtn = document.getElementById('btn-admin-apps-next');
    if (prevBtn) prevBtn.disabled = (data.page <= 1);
    if (nextBtn) nextBtn.disabled = (data.page >= data.total_pages);

    if (apps.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 2rem; color: var(--text-muted);">No student applications found.</td></tr>`;
      return;
    }

    tbody.innerHTML = apps.map(a => `
      <tr>
        <td><strong>${escapeHtml(a.applicant_name || 'Student')}</strong></td>
        <td>${escapeHtml(a.applicant_email || '-')}</td>
        <td><strong>${escapeHtml(a.company)}</strong></td>
        <td>${escapeHtml(a.role)}</td>
        <td><span class="badge-status ${a.status.toLowerCase()}">${escapeHtml(a.status)}</span></td>
        <td>${escapeHtml(a.applied_date || '-')}</td>
        <td>
          ${a.apply_url ? `<a href="${escapeHtml(a.apply_url)}" target="_blank" rel="noopener noreferrer" style="color: var(--primary); font-size: 0.8rem; text-decoration: underline;">${escapeHtml(getHostname(a.apply_url))} ↗</a>` : '<span style="color: var(--text-muted); font-size: 0.8rem;">Direct Hub</span>'}
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--danger); padding: 1.5rem;">Error: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function changeAdminAppsPage(delta) {
  const newPage = adminAppsState.page + delta;
  if (newPage >= 1 && newPage <= adminAppsState.totalPages) {
    loadAdminApplications(newPage);
  }
}

// Admin Analytics Section
async function loadAdminAnalytics() {
  const container = document.getElementById('admin-analytics-container');
  if (!container) return;

  container.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 3rem; color: var(--text-secondary);">Calculating live platform metrics...</div>`;

  try {
    const res = await fetchWithAuth('/api/admin/analytics');
    if (!res.ok) throw new Error('Failed to load platform analytics');

    const data = await res.json();
    const a = data.analytics || {};

    const users = a.users || {};
    const apps = a.applications || {};
    const opps = a.opportunities || {};
    const sources = a.sources || {};

    container.innerHTML = `
      <div style="background: #ffffff; border: 1px solid var(--border-color); border-radius: 8px; padding: 1.25rem;">
        <h4 style="font-weight: 700; font-size: 1rem; margin-bottom: 1rem; color: var(--primary);">👥 User Distribution</h4>
        <div style="display: flex; flex-direction: column; gap: 0.6rem; font-size: 0.875rem;">
          <div style="display: flex; justify-content: space-between;"><span>Total Registered Users:</span><strong>${users.total || 0}</strong></div>
          <div style="display: flex; justify-content: space-between;"><span>Active Users:</span><strong style="color: var(--success);">${users.active || 0}</strong></div>
          <div style="display: flex; justify-content: space-between;"><span>Students:</span><strong>${users.students || 0}</strong></div>
          <div style="display: flex; justify-content: space-between;"><span>Administrators:</span><strong style="color: #4338ca;">${users.admins || 0}</strong></div>
        </div>
      </div>

      <div style="background: #ffffff; border: 1px solid var(--border-color); border-radius: 8px; padding: 1.25rem;">
        <h4 style="font-weight: 700; font-size: 1rem; margin-bottom: 1rem; color: #4f46e5;">📝 Application Status Breakdown</h4>
        <div style="display: flex; flex-direction: column; gap: 0.6rem; font-size: 0.875rem;">
          <div style="display: flex; justify-content: space-between;"><span>Total Applications:</span><strong>${apps.total || 0}</strong></div>
          ${Object.entries(apps.breakdown || {}).map(([st, cnt]) => `
            <div style="display: flex; justify-content: space-between;"><span>${escapeHtml(st)}:</span><strong>${cnt}</strong></div>
          `).join('')}
        </div>
      </div>

      <div style="background: #ffffff; border: 1px solid var(--border-color); border-radius: 8px; padding: 1.25rem;">
        <h4 style="font-weight: 700; font-size: 1rem; margin-bottom: 1rem; color: var(--success);">💼 Opportunity Quality &amp; Gate</h4>
        <div style="display: flex; flex-direction: column; gap: 0.6rem; font-size: 0.875rem;">
          <div style="display: flex; justify-content: space-between;"><span>Total Opportunities:</span><strong>${opps.total || 0}</strong></div>
          <div style="display: flex; justify-content: space-between;"><span>Verified Listings:</span><strong style="color: var(--success);">${opps.verified || 0}</strong></div>
          <div style="display: flex; justify-content: space-between;"><span>Pending Review:</span><strong style="color: var(--warning);">${opps.pending_review || 0}</strong></div>
          <div style="display: flex; justify-content: space-between;"><span>Rejected:</span><strong style="color: var(--danger);">${opps.rejected || 0}</strong></div>
        </div>
      </div>

      <div style="background: #ffffff; border: 1px solid var(--border-color); border-radius: 8px; padding: 1.25rem;">
        <h4 style="font-weight: 700; font-size: 1rem; margin-bottom: 1rem; color: var(--text-primary);">📡 Feed &amp; Source Ingestion</h4>
        <div style="display: flex; flex-direction: column; gap: 0.6rem; font-size: 0.875rem;">
          <div style="display: flex; justify-content: space-between;"><span>Registered Sources:</span><strong>${sources.total || 0}</strong></div>
          <div style="display: flex; justify-content: space-between;"><span>Active Ingestion Feeds:</span><strong style="color: var(--success);">${sources.active || 0}</strong></div>
        </div>
      </div>
    `;
  } catch (err) {
    container.innerHTML = `<div style="grid-column: 1 / -1; color: var(--danger); text-align: center; padding: 2rem;">Error: ${escapeHtml(err.message)}</div>`;
  }
}

async function loadAdminSecurityStatus() {
  const container = document.getElementById('admin-security-status-container');
  if (!container) return;

  try {
    const res = await fetchWithAuth('/api/admin/security-status');
    if (res.ok) {
      const data = await res.json();
      container.innerHTML = `
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem;">
          <div style="background: var(--bg-page); padding: 1rem; border-radius: var(--radius-md); border: 1px solid var(--border-color);">
            <div style="font-size: 0.75rem; font-weight: 700; color: var(--text-muted);">SSRF &amp; IP FILTERING</div>
            <div style="font-size: 1rem; font-weight: 700; color: var(--success); margin-top: 0.25rem;">✓ Active &amp; Enforced</div>
            <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.25rem;">Blocks RFC1918, 127.0.0.1, localhost & metadata</div>
          </div>
          <div style="background: var(--bg-page); padding: 1rem; border-radius: var(--radius-md); border: 1px solid var(--border-color);">
            <div style="font-size: 0.75rem; font-weight: 700; color: var(--text-muted);">PUBLISHING GATE</div>
            <div style="font-size: 1rem; font-weight: 700; color: var(--success); margin-top: 0.25rem;">✓ Verified Only</div>
            <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.25rem;">Strict publication filter on all student APIs</div>
          </div>
          <div style="background: var(--bg-page); padding: 1rem; border-radius: var(--radius-md); border: 1px solid var(--border-color);">
            <div style="font-size: 0.75rem; font-weight: 700; color: var(--text-muted);">TOKEN BLACKLIST</div>
            <div style="font-size: 1rem; font-weight: 700; color: var(--primary); margin-top: 0.25rem;">SHA-256 Validated</div>
            <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.25rem;">Instant session revocation on logout</div>
          </div>
        </div>
      `;
    }
  } catch (e) {
    container.innerHTML = `<span style="color: var(--danger);">Error loading security status</span>`;
  }
}

async function loadAdminHealth() {
  const container = document.getElementById('admin-health-container');
  if (!container) return;

  try {
    const res = await fetchWithAuth('/api/admin/system-health');
    if (res.ok) {
      const health = await res.json();
      container.innerHTML = `
        <div style="font-weight: 700; color: ${health.status === 'HEALTHY' ? 'var(--success)' : 'var(--warning)'}; font-size: 1.1rem; margin-bottom: 1rem;">
          SYSTEM STATUS: ${escapeHtml(health.status)}
        </div>
        <div style="display: grid; grid-template-columns: 1fr 2fr; gap: 0.5rem; font-size: 0.875rem;">
          ${Object.entries(health.checks || {}).map(([k, v]) => `
            <div style="font-weight: 600;">${escapeHtml(k)}</div>
            <div>${escapeHtml(String(v))}</div>
          `).join('')}
        </div>
      `;
    }
  } catch (e) {
    container.innerHTML = `<span style="color: var(--danger);">Error checking health</span>`;
  }
}

// ==========================================================================
// AUTH MODAL
// ==========================================================================

let authMode = 'login';

function showAuthModal(mode = 'login') {
  authMode = mode;
  const modal = document.getElementById('auth-modal');
  const title = document.getElementById('auth-modal-title');
  const submitBtn = document.getElementById('auth-submit-btn');
  const prompt = document.getElementById('auth-toggle-prompt');
  const link = document.getElementById('auth-toggle-link');

  if (mode === 'login') {
    if (title) title.textContent = 'Welcome back';
    if (submitBtn) submitBtn.textContent = 'Sign In';
    if (prompt) prompt.textContent = "Don't have an account?";
    if (link) link.textContent = 'Create an account';
  } else {
    if (title) title.textContent = 'Create an account';
    if (submitBtn) submitBtn.textContent = 'Create an account';
    if (prompt) prompt.textContent = 'Already have an account?';
    if (link) link.textContent = 'Sign In';
  }

  const confirmPwGroup = document.getElementById('auth-confirm-pw-group');
  if (confirmPwGroup) {
    confirmPwGroup.style.display = (mode === 'register') ? 'block' : 'none';
  }

  const registering = mode === 'register';
  const name = document.getElementById('auth-name');
  const password = document.getElementById('auth-password');
  const confirmation = document.getElementById('auth-confirm-password');
  document.getElementById('auth-name-group').hidden = !registering;
  document.getElementById('auth-password-help').hidden = !registering;
  document.getElementById('auth-error-msg').style.display = 'none';
  name.required = registering;
  name.disabled = !registering;
  password.minLength = registering ? 12 : 1;
  password.autocomplete = registering ? 'new-password' : 'current-password';
  confirmation.required = registering;
  confirmation.disabled = !registering;
  if (modal) modal.style.display = 'flex';
  googleSignInSetup ??= setupGoogleSignIn();
}

function closeAuthModal() {
  const modal = document.getElementById('auth-modal');
  if (modal) modal.style.display = 'none';
}

function toggleAuthMode() {
  showAuthModal(authMode === 'login' ? 'register' : 'login');
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const registering = authMode === 'register';
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  const confirmation = document.getElementById('auth-confirm-password').value;
  const name = document.getElementById('auth-name').value.trim();
  const submit = document.getElementById('auth-submit-btn');
  document.getElementById('auth-error-msg').style.display = 'none';

  if (registering && name.length < 2) return showAuthError('Enter your full name.');
  if (new TextEncoder().encode(password).length > 72) return showAuthError('Use a password of at most 72 UTF-8 bytes.');
  if (registering && (!password.trim() || password !== confirmation)) {
    return showAuthError(password.trim() ? 'Passwords do not match.' : 'Enter a password containing text.');
  }

  submit.disabled = true;
  const originalLabel = submit.textContent;
  submit.textContent = registering ? 'Creating account...' : 'Signing in...';
  try {
    const response = await fetch(registering ? '/api/auth/register' : '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(registering ? { email, name, password, confirm_password: confirmation } : { email, password })
    });
    const data = await safeApiResponse(response);
    await finishSignIn(data);
  } catch (error) {
    showAuthError(error.message || 'Sign-in failed.');
  } finally {
    submit.disabled = false;
    submit.textContent = originalLabel;
  }
}

function initializePasswordRecovery() {
  const dialog = document.getElementById('password-recovery');
  const form = document.getElementById('recovery-form');
  const link = document.getElementById('recovery-link');
  const email = document.getElementById('recovery-email');
  const password = document.getElementById('recovery-password');
  const confirmation = document.getElementById('recovery-confirm');
  const status = document.getElementById('recovery-status');
  const submit = document.getElementById('recovery-submit');
  let token = new URLSearchParams(location.hash.slice(1)).get('reset');
  if (token) history.replaceState(history.state, '', location.pathname + location.search);

  function openRecovery(withToken) {
    form.reset();
    status.textContent = '';
    document.getElementById('recovery-title').textContent = withToken ? 'Choose a new password' : 'Reset your password';
    document.getElementById('recovery-email-row').hidden = withToken;
    document.getElementById('recovery-password-rows').hidden = !withToken;
    email.required = !withToken;
    password.required = confirmation.required = withToken;
    email.value = withToken ? '' : document.getElementById('auth-email').value;
    submit.textContent = withToken ? 'Update password' : 'Send recovery link';
    dialog.showModal();
  }

  document.getElementById('recovery-close').addEventListener('click', () => dialog.close());
  link.addEventListener('click', () => {
    token = null;
    openRecovery(false);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (token && (password.value !== confirmation.value || new TextEncoder().encode(password.value).length > 72)) {
      status.textContent = 'Use matching passwords of 12 characters or more and at most 72 UTF-8 bytes.';
      return;
    }
    submit.disabled = true;
    try {
      const response = await fetch(token ? '/api/auth/reset-password' : '/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(token
          ? { token, password: password.value, confirm_password: confirmation.value }
          : { email: email.value.trim() })
      });
      const data = await safeApiResponse(response);
      if (token) {
        clearSessionUI();
        token = null;
        form.reset();
        dialog.close();
        showAuthModal('login');
        showToast('Password updated. Sign in with your new password.');
      } else {
        status.textContent = data.message;
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });

  if (token) openRecovery(true);
  fetch('/api/auth/password-recovery/config')
    .then(response => response.ok ? response.json() : {})
    .then(config => { link.hidden = !config.available; })
    .catch(() => {});
}

let googleSignInSetup;

async function setupGoogleSignIn() {
  const container = document.getElementById('auth-google');
  if (!container) return;
  try {
    const response = await fetch('/api/auth/google/config');
    if (!response.ok) return;
    const { client_id: clientId } = await response.json();
    if (!clientId) return;

    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
    window.google.accounts.id.initialize({ client_id: clientId, callback: handleGoogleSignIn });
    window.google.accounts.id.renderButton(container, { theme: 'outline', size: 'large' });
    container.hidden = false;
  } catch (error) {
    console.warn('Google sign-in could not load:', error);
  }
}

async function handleGoogleSignIn({ credential }) {
  try {
    const response = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential })
    });
    const data = await safeApiResponse(response);
    await finishSignIn(data);
  } catch (error) {
    showAuthError(error.message || 'Google sign-in failed.');
  }
}

function authErrorMessage(data, fallback) {
  if (Array.isArray(data.detail)) {
    const fields = { name: 'Full name', email: 'Email', password: 'Password', confirm_password: 'Confirm password' };
    return data.detail.map(({ loc, msg }) => {
      const field = fields[loc?.at(-1)];
      return field ? field + ' - ' + msg.replace(/^Value error, /, '') : msg;
    }).join(' ');
  }
  return data.detail || fallback;
}

function showAuthError(message) {
  const error = document.getElementById('auth-error-msg');
  error.textContent = message;
  error.style.display = 'block';
}

async function finishSignIn(data) {
  const targetTab = state.pendingTab || state.activeTab;
  state.pendingTab = null;
  state.user = data.user;
  closeAuthModal();
  updateUserInterface();
  await loadSavedIds();
  showToast(data.is_new_user ? 'Account created.' : 'Signed in.');
  if (data.user.role === 'ADMIN') switchTab('admin');
  else if (!data.user.is_onboarded) startOnboardingWizard();
  else switchTab(targetTab);
}

// ==========================================================================

function copyWebhookUrl() {
  const fullUrl = window.location.origin + '/api/opportunities/webhook/telegram';
  navigator.clipboard.writeText(fullUrl).then(() => {
    showToast('Telegram Webhook URL copied to clipboard!');
  }).catch(() => {
    prompt('Copy Telegram Webhook URL:', fullUrl);
  });
}

async function loadAdminSyncStatus() {
  const stateEl = document.getElementById('sync-metric-state');
  const intervalEl = document.getElementById('sync-metric-interval');
  const lastRunEl = document.getElementById('sync-metric-last-run');
  const lastCountEl = document.getElementById('sync-metric-last-count');
  const historyBody = document.getElementById('admin-sync-history-body');
  const webhookCode = document.getElementById('telegram-webhook-url');

  if (webhookCode) {
    webhookCode.textContent = `POST ${window.location.origin}/api/opportunities/webhook/telegram`;
  }

  try {
    const res = await fetchWithAuth('/api/opportunities/sync/admin-status');
    if (!res.ok) throw new Error('Failed to load scheduler status');
    const data = await res.json();

    if (stateEl) {
      if (data.is_ingesting) {
        stateEl.textContent = 'INGESTING...';
        stateEl.style.color = '#d97706';
      } else if (data.active) {
        stateEl.textContent = 'ACTIVE';
        stateEl.style.color = '#059669';
      } else {
        stateEl.textContent = 'PAUSED';
        stateEl.style.color = '#6b7280';
      }
    }

    if (intervalEl) intervalEl.textContent = `${data.interval_minutes || 20} min`;
    if (lastRunEl) {
      if (data.last_run_time) {
        const d = new Date(data.last_run_time);
        lastRunEl.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      } else {
        lastRunEl.textContent = 'None yet (Waiting)';
      }
    }

    if (lastCountEl) {
      const rep = data.last_run_result || {};
      const newJobs = rep.published ?? rep.verified ?? 0;
      lastCountEl.textContent = `${newJobs} new jobs`;
    }

    if (historyBody) {
      const history = data.run_history || [];
      if (history.length === 0) {
        historyBody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--text-muted); padding: 1.5rem;">No background runs recorded in current session yet. Automatic ingestion runs every ${data.interval_minutes || 20}m.</td></tr>`;
      } else {
        historyBody.innerHTML = history.map(h => {
          const timeStr = h.timestamp ? new Date(h.timestamp).toUTCString().replace('GMT', 'UTC') : '-';
          const isOk = h.status === 'success';
          const partial = h.status === 'partial';
          const statusBadge = isOk 
            ? `<span class="badge-status active" style="background:#f0fdf4;color:#15803d;border:1px solid #86efac;">SUCCESS</span>`
            : `<span class="badge-status failed" style="background:#fef2f2;color:#b91c1c;border:1px solid #fca5a5;">${partial ? 'PARTIAL' : 'ERROR'}</span>`;
          const sources = (h.sources || []).join(', ') || '—';
          const details = isOk ? `Found ${h.found || 0}, Saved ${h.saved || 0}` : (h.error || 'Pipeline warning');
          return `
            <tr>
              <td><strong>${escapeHtml(timeStr)}</strong></td>
              <td>${statusBadge}</td>
              <td>${h.found || 0}</td>
              <td>${h.saved || 0}</td>
              <td><span style="font-weight:700; color:#059669;">${h.verified || 0}</span></td>
              <td><span style="font-size:0.8rem; color:var(--text-muted);">${escapeHtml(sources)}</span></td>
              <td><span style="font-size:0.8rem;">${escapeHtml(details)}</span></td>
            </tr>
          `;
        }).join('');
      }
    }
  } catch (err) {
    if (historyBody) {
      historyBody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--danger); padding: 1.5rem;">Failed to load sync status: ${escapeHtml(err.message)}</td></tr>`;
    }
  }
}

function startLiveFeedWatcher() {
  let lastSync = null;
  let pending = false;

  async function checkLiveUpdates() {
    if (document.hidden || pending) return;
    pending = true;
    const statusLabels = document.querySelectorAll('[data-feed-status]');
    const lastTimes = document.querySelectorAll('[data-feed-time]');
    try {
      const response = await fetch('/api/opportunities/sync/status', { cache: 'no-store' });
      if (!response.ok) throw new Error('Sync status unavailable');
      const data = await response.json();
      let message = 'Automatic source checks are paused';
      if (data.is_ingesting) message = 'Checking job sources…';
      else if (data.last_error) message = 'Some job sources could not be refreshed';
      else if (data.active) message = `Automatic source checks every ${data.interval_minutes} minutes`;
      statusLabels.forEach(label => { label.textContent = message; });
      lastTimes.forEach(label => {
        label.textContent = data.last_run_time
          ? `Last check ${new Date(data.last_run_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
          : '';
      });
      if (data.last_run_time && data.last_run_time !== lastSync) {
        await triggerFeedRefresh();
      }
      lastSync = data.last_run_time;
    } catch (error) {
      statusLabels.forEach(label => { label.textContent = 'Sync status is temporarily unavailable'; });
    } finally {
      pending = false;
    }
  }

  checkLiveUpdates();
  setInterval(checkLiveUpdates, 45000);
  document.addEventListener('visibilitychange', checkLiveUpdates);
}

// ==========================================================================
// HELPERS
// ==========================================================================

function getHostname(urlStr) {
  if (!urlStr) return '';
  try {
    const u = new URL(urlStr);
    return u.hostname.replace('www.', '');
  } catch (e) {
    return urlStr.substring(0, 20);
  }
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function showToast(message, duration = 3000) {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.3s ease';
    setTimeout(() => toast.remove(), 300);
  }, duration);
}
