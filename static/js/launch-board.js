(function(){
  const S = {
    user:null, profile:null, authMode:"login",
    provider:{q:"", specialty:"", zip:"", radius_mi:"25", state_code:""},
    providerCache:new Map(), providerInflight:new Map(), facetsLoading:false,
    providerCards:new Map(), releasedContacts:new Map(), directoryContacts:new Map(), providerReq:0, providerAbort:null, providerPendingKey:null,
    providerOffset:0, providerTotal:null, providerEstimate:null, providerEstimateIsLowerBound:false, directoryEstimate:null,
    providerHasNext:false, facetCategories:{},
    providerLastData:null, facetsLoaded:false, activeCounts:null,
    dataFilters:{q:"",category:"",specialty:"",state_code:"",zip_code:"",radius_mi:"",resume:"",contact:""},
    dataCursor:"", dataBack:[], dataRequest:0, dataAbort:null, dataFacetsLoaded:false,
    dataUnlocked:new Map(), dataSelected:new Set(), dataLookupJobs:new Map(), dataLastItems:[], dataLookupPolling:new Set(), aiDataCards:new Map(),
    // Messaging + talent pools
    threads:[], activeThread:null, threadPoll:null, livePagePoll:null, activePage:"", msgFilter:"",
    threadsReq:0, threadReq:0,
    pools:[], activePool:null, poolStage:"", poolMembership:new Map(), poolsReq:0,
    selectedMedhuntCreditUsers:new Set(),
    // Candidate matching
    jobsById:new Map(), matchJobId:null, matchRun:null,
    // Bulk selection in the directory / AI results
    selected:new Set(),
    // Saved searches (standing sourcing criteria + their alerts)
    searches:null,
    // Duplicates review + job orders (the recruiter's org/postings hub)
    dupes:[], employer:null, templates:[], credits:null,
    // Which optional integrations this deployment has on (GET /api/features).
    features:{},
    jobAlerts:[], subStatuses:[],
    // Travel pay calculator: retain the exact request/result so the comparison
    // can be saved without recomputing it with different assumptions.
    payInputs:null, payPackage:null
  };

  const $ = (sel, root=document) => root.querySelector(sel);
  const $$ = (sel, root=document) => Array.from(root.querySelectorAll(sel));
  function esc(value){
    return (value == null ? "" : String(value)).replace(/[&<>"']/g, c => {
      if (c === "&") return "&amp;";
      if (c === "<") return "&lt;";
      if (c === ">") return "&gt;";
      if (c === '"') return "&quot;";
      return "&#39;";
    });
  }
  const token = () => localStorage.getItem("hb_token") || "";
  const setToken = v => v ? localStorage.setItem("hb_token", v) : localStorage.removeItem("hb_token");
  const setRefresh = v => v ? localStorage.setItem("hb_refresh", v) : localStorage.removeItem("hb_refresh");
  const isRecruiter = () => S.user && ["recruiter","employer","admin"].includes(S.user.role);
  const isAdmin = () => S.user && S.user.role === "admin";
  const initials = (f,l) => ((f||" ")[0] + (l||" ")[0]).toUpperCase();
  // Provider identity is withheld until the recruiter deliberately reveals the
  // contact, so the directory shows initials only ("T. H.") up to that point.
  const isRevealed = id => S.releasedContacts.has(id);
  // The server only sends first/last name once the profile is released; until
  // then all we have (and all we show) is `masked_name`.
  const displayName = (p) => {
    const full = `${(p.first_name || "").trim()} ${(p.last_name || "").trim()}`.trim();
    return (isRevealed(p.profile_id) && full) ? full : (p.masked_name || "—");
  };
  const loading = text => `<div class="loading-state"><span class="spinner"></span><strong>${esc(text)}</strong></div>`;
  // Finished states, with no spinner. These used to reuse loading(), which left
  // a spinner turning under "No notifications" and under every error — a page
  // that has given up must not look like a page still working.
  const stateBlock = (icon, text, hint, cls) =>
    `<div class="loading-state ${cls}"><i class="fas ${icon}"></i><strong>${esc(text)}</strong>${
      hint ? `<span class="state-hint">${esc(hint)}</span>` : ""}</div>`;
  const emptyState = (text, hint = "", icon = "fa-inbox") =>
    stateBlock(icon, text, hint, "is-empty");
  const errorState = (text, hint = "That is usually temporary — try again in a moment.") =>
    stateBlock("fa-triangle-exclamation", text, hint, "is-error");
  // Same state blocks, but legal inside a <tbody>. Column counts must match the
  // <thead> in board.html so the state spans the full table width.
  const JOB_COLS = 5, PROVIDER_COLS = 7;   // NPI directory fields + selection/contact
  const stateRow = (cols, html) => `<tr class="row-state"><td colspan="${cols}">${html}</td></tr>`;
  const loadingRow = (cols, text) => stateRow(cols, loading(text));
  const emptyRow = (cols, text, hint, icon) => stateRow(cols, emptyState(text, hint, icon));
  const errorRow = (cols, text) => stateRow(cols, errorState(text));
  const clean = value => (value == null ? "" : String(value)).replace(/\s+/g, " ").trim();
  const short = (value, limit=64) => {
    const text = clean(value);
    return text.length > limit ? text.slice(0, limit - 1).trim() + "..." : text;
  };
  const placeholder = text => `<span class="contact-placeholder">${esc(text)}</span>`;
  const noisyProfileText = value => {
    const text = clean(value);
    if (!text) return true;
    if (text.length > 72) return true;
    if (/@|\(\d{3}\)|\d{3}[-.\s]\d{3}[-.\s]\d{4}|[_-]{4,}|•/.test(text)) return true;
    if (/\u2022|\u00e2\u20ac\u00a2/.test(text)) return true;
    if (/^\d+\s+/.test(text)) return true;
    if (/\b(road|rd|street|st|drive|dr|court|ct|way|avenue|ave|blvd|lane|ln|apt|suite)\b/i.test(text)) return true;
    if (/\b(summary|membership|organizational|education|licensure|certifications?|experience|social media|proficiency|training)\b/i.test(text)) return true;
    return false;
  };
  const providerSubtitle = p => {
    if (!noisyProfileText(p.specialty)) return short(p.specialty, 58);
    if (!noisyProfileText(p.headline)) return short(p.headline, 58);
    if (p.provider_category && !["Other", "Others"].includes(p.provider_category)) return `${p.provider_category} provider`;
    if (p.profession_type) return `${p.profession_type} provider`;
    return "Healthcare provider";
  };
  const providerLocation = p => {
    const city = noisyProfileText(p.city) ? "" : clean(p.city);
    const state = /^[A-Z]{2}$/.test(clean(p.state_code).toUpperCase()) ? clean(p.state_code).toUpperCase() : "";
    return [city, state].filter(Boolean).join(", ");
  };

  async function api(method, path, body, _retried, signal){
    const headers = {};
    let transientAuthFailure = false;
    if (body !== undefined && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
    if (token()) headers.Authorization = "Bearer " + token();
    // no-store: this data (threads, pools, counts) changes constantly, and a
    // cached GET would silently render stale state after a write.
    const res = await fetch(path, {method, headers, cache:"no-store", signal, body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined});
    // Single active session: the server signals (via header) that this login was
    // superseded by one on another device. Sign out locally and say why.
    if (res.status === 401 && token() && res.headers.get("X-Session-Superseded") === "1"){
      handleSuperseded();
      const err = new Error("Signed out"); err.status = 401; err.superseded = true; throw err;
    }
    // The 30-minute access token expired: silently trade the refresh token for a
    // new pair and replay the request once, so a working session isn't kicked to
    // the login screen mid-task. Never for the auth endpoints themselves.
    if (res.status === 401 && token() && !_retried && !path.startsWith("/api/auth/")){
      const outcome = await refreshTokens();
      if (outcome === "ok") return api(method, path, body, true, signal);
      if (outcome === "superseded"){
        const err = new Error("Signed out"); err.status = 401; err.superseded = true; throw err;
      }
      if (outcome === "rejected"){
        signOutExpired();
        const err = new Error("Session expired"); err.status = 401; err.expired = true; throw err;
      }
      // A network/5xx failure while refreshing is not proof that the session is
      // dead. Preserve the tokens so a page refresh can retry instead of
      // turning a temporary outage into an apparent logout.
      transientAuthFailure = true;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch(e) { data = text; }
    if (!res.ok) {
      const detail = data && data.detail ? data.detail : res.statusText;
      const err = new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
      err.status = res.status;
      err.transientAuth = transientAuthFailure;
      throw err;
    }
    return data;
  }
  // Clear local auth and reload to the signed-out screen, leaving a one-shot
  // flag so the reason can be shown once on the landing page.
  function handleSuperseded(){
    if (S._superseded) return;
    S._superseded = true;
    setToken(""); setRefresh("");
    try { localStorage.setItem("hb_signout_reason", "superseded"); } catch(e){}
    location.reload();
  }
  // Clear a dead session and return to the signed-out screen. Used when the
  // refresh token itself is rejected (expired after 30 days, revoked, or the
  // password was reset) — nothing works until the user signs in again.
  function signOutExpired(){
    if (S._signedOut) return;
    S._signedOut = true;
    setToken(""); setRefresh("");
    location.reload();
  }
  // Exchange the refresh token for a fresh access+refresh pair. Concurrent 401s
  // share one in-flight refresh so we never fire several at once (each rotation
  // revokes the previous refresh token). Returns: "ok" | "superseded" |
  // "rejected" (refresh token no good) | "error" (transient/network).
  let _refreshing = null;
  function refreshTokens(){
    if (_refreshing) return _refreshing;
    const rt = localStorage.getItem("hb_refresh");
    if (!rt) return Promise.resolve("rejected");
    _refreshing = (async () => {
      try {
        const res = await fetch("/api/auth/refresh", {
          method:"POST", headers:{"Content-Type":"application/json"},
          cache:"no-store", body: JSON.stringify({refresh_token: rt}),
        });
        if (res.status === 401 && res.headers.get("X-Session-Superseded") === "1"){
          handleSuperseded(); return "superseded";
        }
        if (res.status === 401 || res.status === 403) return "rejected";
        if (!res.ok) return "error";
        const data = await res.json().catch(() => null);
        if (!data || !data.access_token) return "error";
        setToken(data.access_token); setRefresh(data.refresh_token);
        return "ok";
      } catch(e) {
        return "error";
      } finally {
        _refreshing = null;
      }
    })();
    return _refreshing;
  }
  const get = (p, options={}) => api("GET", p, undefined, false, options.signal);
  const getWithSignal = (p, signal) => get(p, {signal});
  const post = (p,b={}) => api("POST", p, b);
  const patch = (p,b={}) => api("PATCH", p, b);
  const put = (p,b={}) => api("PUT", p, b);
  const employerDashboardPath = () => "/api/employers/me/dashboard" +
    (S.employer && S.employer.employer_id
      ? `?employer_id=${encodeURIComponent(S.employer.employer_id)}` : "");

  async function login(email,password){
    const r = await post("/api/auth/login", {email, password, mfa_code:null});
    setToken(r.access_token); setRefresh(r.refresh_token);
  }
  async function register(payload){
    const r = await post("/api/auth/register", payload);
    setToken(r.access_token); setRefresh(r.refresh_token);
  }

  function applyRole(){
    $$(".recruiter-only").forEach(el => el.classList.toggle("hidden", !isRecruiter()));
    $$(".seeker-only").forEach(el => el.classList.toggle("hidden", isRecruiter()));
    $$(".admin-only").forEach(el => el.classList.toggle("hidden", !isAdmin()));
    if (!isRecruiter() && $("#page-providers").classList.contains("active")) showPage("dashboard");
    if (!isAdmin() && $("#page-admin").classList.contains("active")) showPage("dashboard");
  }

  async function loadMe(attempt=0){
    if (!token()) return false;
    try {
      S.user = await get("/api/auth/me");
      // An unverified account (only possible when email delivery is on) is held
      // at a verification gate rather than let into the app.
      if (S.user.status === "pending_verify"){ showVerifyGate(); return "pending"; }
      S.profile = null;
      // Recruiters/admins do not have a candidate Profile row. Only a
      // job-seeker account should call this endpoint.
      if (S.user.role === "job_seeker") {
        try { S.profile = await get("/api/profiles/me"); } catch(e) { S.profile = null; }
      }
      applyRole();
      const name = S.profile ? `${S.profile.first_name} ${S.profile.last_name}` : S.user.email.split("@")[0];
      const role = isRecruiter() ? "Recruiter" : (S.profile && (S.profile.specialty || S.profile.profession_type)) || "Healthcare Pro";
      $("#mini-name").textContent = name; $("#top-name").textContent = name.split(" ")[0];
      $("#mini-role").textContent = role;
      const av = S.profile ? initials(S.profile.first_name,S.profile.last_name) : S.user.email[0].toUpperCase();
      $("#mini-avatar").textContent = av; $("#top-avatar").textContent = av;
      $("#landing").classList.add("hidden");
      $("#auth-gate").classList.add("hidden");
      $("#verify-gate").classList.add("hidden");
      $("#app-shell").classList.remove("hidden");
      return true;
    } catch(e) {
      // Do not destroy a usable refresh token because the first request after
      // navigation raced the API restarting or a connection briefly dropped.
      // One short retry is enough to cover normal mobile/network handoffs.
      if (attempt === 0 && (e.transientAuth || !e.status || e.status >= 500)) {
        await new Promise(resolve => setTimeout(resolve, 350));
        return loadMe(1);
      }
      if (e.expired || e.superseded) {
        setToken(""); setRefresh("");
      }
      return false;
    }
  }

  function showVerifyGate(){
    $("#boot-splash").classList.add("hidden");
    $("#auth-gate").classList.add("hidden");
    $("#app-shell").classList.add("hidden");
    const g = $("#verify-gate");
    if (!g) return;
    g.classList.remove("hidden");
    const em = $("#verify-email");
    if (em && S.user) em.textContent = S.user.email;
  }
  function verifyMsg(text, kind){
    const m = $("#verify-msg");
    if (m){ m.className = "verify-msg" + (kind ? " " + kind : ""); m.textContent = text; }
  }

  function setPasswordVisible(visible){
    $("#auth-password").type = visible ? "text" : "password";
    $("#auth-pw-toggle").setAttribute("aria-label", visible ? "Hide password" : "Show password");
    $("#auth-pw-toggle i").className = visible ? "fas fa-eye-slash" : "fas fa-eye";
  }

  function clearAuthError(){
    $("#auth-error").textContent = "";
    $$("#auth-form [aria-invalid]").forEach(el => el.removeAttribute("aria-invalid"));
  }

  function showAuthMode(mode){
    const signup = mode === "signup";
    S.authMode = mode;
    $("#signup-fields").hidden = !signup;
    $("#auth-title").textContent = signup ? "Create your account" : "Welcome back";
    $("#auth-subtitle").textContent = signup ? "Choose how you’ll use MedHunt." : "Sign in to your MedHunt account.";
    $("#auth-submit").textContent = signup ? "Create account" : "Sign in";
    $("#auth-prompt").textContent = signup ? "Already have an account?" : "New to MedHunt?";
    $("#auth-switch").textContent = signup ? "Sign in" : "Create account";
    $("#auth-hint").hidden = !signup;
    $("#auth-forgot").hidden = signup;
    $("#signup-agree-row").hidden = !signup;
    $("#auth-agree").disabled = !signup;
    $("#auth-agree").checked = false;
    const password = $("#auth-password");
    password.autocomplete = signup ? "new-password" : "current-password";
    if (signup) password.setAttribute("aria-describedby", "auth-hint");
    else password.removeAttribute("aria-describedby");
    password.value = "";
    setPasswordVisible(false);
    clearAuthError();
  }

  async function submitAuth(){
    const btn = $("#auth-submit");
    if (btn.disabled) return;
    const err = $("#auth-error");
    const emailInput = $("#auth-email");
    const email = emailInput.value.trim();
    const password = $("#auth-password").value;
    const mode = S.authMode;
    clearAuthError();
    function invalid(input, message){
      err.textContent = message;
      input.setAttribute("aria-invalid", "true");
      input.focus();
    }
    if (!email || !emailInput.checkValidity()) return invalid(emailInput, "Enter a valid email address.");
    if (!password) return invalid($("#auth-password"), "Enter your password.");
    if (mode === "signup"){
      const length = Array.from(password).length;
      if (length < 8 || length > 128) return invalid($("#auth-password"), "Use 8 to 128 characters for your password.");
      if (!$("#auth-agree").checked) return invalid($("#auth-agree"), "Agree to the Terms of Service and Privacy Policy to continue.");
    }
    btn.disabled = true;
    $("#auth-switch").disabled = true;
    btn.textContent = mode === "signup" ? "Creating account…" : "Signing in…";
    try {
      if (mode === "signup") {
        await register({
          email, password,
          role: $("input[name='signup-role']:checked").value,
          first_name: $("#auth-first").value.trim(),
          last_name: $("#auth-last").value.trim()
        });
      } else {
        await login(email,password);
      }
      await startApp();
    } catch(e) {
      let hasInvite = false;
      try { hasInvite = !!localStorage.getItem("hb_invite"); } catch(_) {}
      if (mode === "signup" && hasInvite
          && (e.status === 409 || /already (has an account|registered)/i.test(e.message || ""))) {
        history.replaceState(history.state, "", "#login");
        showAuth("login");
        emailInput.value = email;
        err.textContent = "This email already has a MedHunt account. Sign in with that account to accept the invitation. If you need to reset its password, use Forgot password; the invitation will stay saved.";
        return;
      }
      if (S.authMode === mode) err.textContent = hasInvite && S.authMode === "login" && e.status === 401
        ? "That password did not match this MedHunt account. Use Forgot password if needed; your invitation is still saved."
        : (e.message || "Authentication failed.");
    } finally {
      btn.disabled = false;
      $("#auth-switch").disabled = false;
      btn.textContent = S.authMode === "signup" ? "Create account" : "Sign in";
    }
  }

  function setMobileMenu(open){
    const sidebar = $(".app-shell .sidebar");
    const toggle = $("#mobile-menu-toggle");
    if (!sidebar || !toggle) return;
    sidebar.classList.toggle("nav-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
    toggle.querySelector("i").className = open ? "fas fa-xmark" : "fas fa-bars";
  }

  function showPage(id, {threadId, poolId} = {}){
    setMobileMenu(false);
    // Community Feed is hidden pre-launch (read-only, seeded demo content). The
    // page, social.py API and loadFeed() are kept — remove this line and restore
    // the nav button in board.html to bring it back.
    if (id === "community") id = "dashboard";
    // Retired from the product — keep the code/pages but make them unreachable.
    if (["submissions", "clients", "placements", "extension", "paytools"].includes(id)) id = "dashboard";
    if ((id === "providers" || id === "ai" || id === "extension" || id === "pools"
         || id === "matching" || id === "outreach" || id === "credits" || id === "submissions"
         || id === "applicants" || id === "calculator" || id === "clients" || id === "orgadmin"
         || id === "placements" || id === "medhuntreplies" || id === "employer"
         || id === "analytics") && !isRecruiter()) id = "dashboard";
    // Seeker-only pages: a staffing agency sources candidates, it doesn't find
    // jobs, apply, or keep a resume.
    if ((id === "resume" || id === "applications" || id === "jobs"
         || id === "jobai" || id === "credentials") && isRecruiter()) id = "dashboard";
    // The admin console is for platform admins only.
    if (id === "admin" && !isAdmin()) id = "dashboard";
    if (S.activePage==="medhuntreplies" && id!=="medhuntreplies"){
      clearInterval(inbox.timer);
      ++inbox.listSeq;
      ++inbox.threadSeq;
      $("#my-medhunt-replies").replaceChildren();
      inbox.items=[];
    }
    S.activePage = id;
    stopLivePagePolling();
    if (id !== "messages") stopMessagePolling();
    try { localStorage.setItem("hb_page", id); } catch(e) {}   // restored on refresh
    $$(".page").forEach(p => p.classList.toggle("active", p.id === "page-" + id));
    $$(".nav-item").forEach(n => n.classList.toggle("active", n.dataset.page === id));
    if (id === "dashboard") loadDashboard();
    if (id === "jobs") loadJobs();
    if (id === "providers") loadProviders();
    if (id === "data") { loadData(); loadDataFacets(); }
    if (id === "ai" && !matchMedia("(pointer: coarse)").matches) $("#ai-input").focus({preventScroll:true});
    if (id === "jobai") setTimeout(() => { const el = $("#jai-input"); if (el) el.focus(); }, 60);
    if (id === "extension") loadExtensionPage();
    if (id === "profile") loadProfile();
    if (id === "community") loadFeed();
    if (id === "notifications") { loadNotifications(); refreshNotificationBadge(); startLivePagePolling(id); }
    if (id === "messages") loadMessages(threadId);
    if (id === "medhuntreplies"){
      clearInterval(inbox.timer);
      loadMyMedhuntReplies();
      inbox.timer=setInterval(refreshInboxAccess, 10000);
    }
    if (id === "pools"){
      if (poolId) openPool(poolId);
      else loadPools();
    }
    if (id === "employer") loadEmployer();
    if (id === "orgadmin") loadOrgAdmin();
    if (id === "analytics") { enterAnalytics(); startLivePagePolling(id); }
    if (id === "calculator") loadPayCalculator();
    if (id === "outreach") loadOutreach("campaigns");
    if (id === "credits") loadCredits();
    if (id === "applications") loadApplications();
    if (id === "submissions") loadSubmissions();
    if (id === "clients") loadClients();
    if (id === "placements") loadPlacements();
    if (id === "credentials") loadWallet();
    if (id === "admin") loadAdmin();
  }

  // ---- Admin console (platform super-admin) --------------------------------
  const ADMIN = { tab: "overview", uOffset: 0, uLimit: 25, oOffset: 0, oLimit: 25,
                  lOffset: 0, lLimit: 50, jOffset: 0, jLimit: 25, auOffset: 0, auLimit: 50 };
  let adminApiMonitorTimer = null;
  const ADMIN_COLS = 10, ADMIN_ORG_COLS = 9, ADMIN_LOGIN_COLS = 5, ADMIN_JOB_COLS = 7, ADMIN_AUDIT_COLS = 5;
  const ROLE_LABEL = {job_seeker:"Job seeker", recruiter:"Recruiter", employer:"Employer", admin:"Admin"};
  const STATUS_LABEL = {active:"Active", suspended:"Suspended", pending_verify:"Pending", deleted:"Deleted"};
  const adminDate = iso => iso ? new Date(iso).toLocaleDateString([], {year:"numeric", month:"short", day:"numeric"}) : "—";

  function loadAdmin(){
    if (!isAdmin()) return;
    showAdminTab(ADMIN.tab || "overview");
  }
  function showAdminTab(name){
    if (!S.features.medhunt_backend && ["devices", "replies"].includes(name)) name = "overview";
    clearTimeout(adminApiMonitorTimer);
    adminApiMonitorTimer = null;
    ADMIN.tab = name;
    $$(".admin-tab").forEach(t => t.classList.toggle("active", t.dataset.atab === name));
    $$(".admin-panel").forEach(p => p.classList.toggle("active", p.id === "admin-" + (name === "orgs" ? "orgs" : name)));
    if (name === "overview") { loadAdminOverview(); if (S.features.medhunt_backend) loadAdminApiMonitor(); }
    if (name === "users") loadAdminUsers();
    if (name === "orgs") loadAdminOrgs();
    if (name === "jobs") loadAdminJobs();
    if (name === "logins") loadAdminLogins();
    if (name === "devices") loadMedhuntDevices("#admin-medhunt-devices");
    if (name === "replies") loadMedhuntReplies("#admin-medhunt-replies");
    if (name === "ceipal") loadMedhuntCeipalDeliveries("#admin-medhunt-ceipal");
    if (name === "audit") loadAdminAudit();
  }

  const medhuntDate = value => value ? new Date(Number(value) * 1000).toLocaleString() : "—";
  const medhuntPath = employerId => employerId ? `?employer_id=${encodeURIComponent(employerId)}` : "";

  async function loadMedhuntDevices(selector, employerId=""){
    const box = $(selector);
    if (!box) return;
    box.innerHTML = loading("Loading registered devices...");
    try {
      const data = await get("/api/extension/medhunt/devices" + medhuntPath(employerId));
      const multiple = data.multi_device_accounts || [];
      box.innerHTML = `${multiple.length ? `<p class="team-note"><b>Multiple approved devices:</b> ${multiple.map(a => `${esc(a.email || a.user_id)} (${Number(a.device_count)})`).join(", ")}</p>` : ""}
        <div class="table-wrap"><table class="table"><thead><tr><th>Account</th><th>Device</th><th>Status</th><th>Last used</th><th></th></tr></thead>
        <tbody>${(data.items || []).length ? data.items.map(d => `<tr>
          <td>${esc(d.user_email || d.user_id)}</td>
          <td>${esc(d.device_name || "Browser")} · ${esc(d.installation_suffix || "")}</td>
          <td>${esc(d.status)}${Number(d.approved_device_count || 0) > 1 ? ` · ${Number(d.approved_device_count)} devices` : ""}</td>
          <td>${esc(medhuntDate(d.last_seen))}</td>
          <td>${d.status === "pending" ? `<button class="btn small primary" data-medhunt-approve="${Number(d.id)}" data-medhunt-org="${esc(employerId)}">Approve</button>` : ""}</td>
        </tr>`).join("") : `<tr><td colspan="5">No registered devices.</td></tr>`}</tbody></table></div>`;
    } catch(e) { box.innerHTML = errorState("Could not load extension devices.", e.message); }
  }

  async function approveMedhuntDevice(button){
    try {
      await post(`/api/extension/medhunt/devices/${Number(button.dataset.medhuntApprove)}/approve${medhuntPath(button.dataset.medhuntOrg)}`, {});
      toast("Device approved.", {title:"Extension devices"});
      loadMedhuntDevices(button.dataset.medhuntOrg ? "#org-medhunt-devices" : "#admin-medhunt-devices", button.dataset.medhuntOrg || "");
    } catch(e) { toast(e.message || "Could not approve device.", {kind:"err"}); }
  }

  async function loadMedhuntReplies(selector, employerId=""){
    const box = $(selector);
    if (!box) return;
    box.innerHTML = loading("Loading candidate replies...");
    try {
      const data = await get("/api/extension/medhunt/conversations" + medhuntPath(employerId));
      const items = data.items || [];
      box.innerHTML = `${items.some(item => item.has_reply) ? `<div class="row" style="justify-content:flex-end;margin-bottom:10px"><button class="btn small" data-medhunt-bulk="${esc(employerId)}">Assign selected replies</button></div>` : ""}<div class="table-wrap"><table class="table"><thead><tr><th><input type="checkbox" data-medhunt-select-all aria-label="Select candidate replies"></th><th>Candidate</th><th>Started by</th><th>Candidate replied?</th><th>Assigned recruiter</th><th>Recruiter replied?</th><th>Last activity</th><th></th></tr></thead>
        <tbody>${items.length ? items.map(c => `<tr>
          <td><input type="checkbox" data-medhunt-select="${Number(c.id)}" data-assigned="${esc(c.assigned_recruiter_id || "")}" data-candidate-id="${esc(c.candidate_id)}" ${c.has_reply && !(Number(c.last_outbound_at || 0) > Number(c.last_reply_at || 0)) && c.status !== "opted_out" ? "" : "disabled"}></td>
          <td>${esc(c.candidate_name || "Candidate")}</td><td>${esc(c.initiated_by_email || "Unknown user")}</td><td>${c.has_reply ? `Yes · ${esc(medhuntDate(c.last_reply_at))}` : "No reply yet"}${c.status === "opted_out" ? ` · <b>STOP</b>` : ""}</td>
          <td>${esc(c.assigned_recruiter_email || "Unassigned")}</td>
          <td>${Number(c.last_outbound_at || 0) > Number(c.last_reply_at || 0) ? `Yes · ${esc(c.last_outbound_user_email || "team member")}` : "No"}</td>
          <td>${esc(medhuntDate(c.last_message_at || c.updated))}</td>
          <td><button class="btn small" data-medhunt-conversation="${Number(c.id)}" data-medhunt-org="${esc(employerId)}">Review thread</button></td>
        </tr>`).join("") : `<tr><td colspan="8">No outreach conversations yet.</td></tr>`}</tbody></table></div>`;
      const selectAll = box.querySelector("[data-medhunt-select-all]");
      if (selectAll) selectAll.onchange = () => box.querySelectorAll("[data-medhunt-select]").forEach(item => { if (!item.disabled) item.checked = selectAll.checked; });
      const bulk = box.querySelector("[data-medhunt-bulk]");
      if (bulk) bulk.onclick = () => openMedhuntBulkAssign(box, employerId);
    } catch(e) { box.innerHTML = errorState("Could not load candidate replies.", e.message); }
  }

  async function loadMedhuntCeipalDeliveries(selector, employerId=""){
    const box = $(selector);
    if (!box) return;
    box.innerHTML = loading("Loading CEIPAL delivery activity...");
    try {
      const data = await get("/api/extension/medhunt/ceipal-deliveries" + medhuntPath(employerId));
      const items = data.items || [];
      const states = {
        uploaded_to_ceipal: ["Uploaded to CEIPAL", "ok"],
        already_in_ceipal: ["Already in CEIPAL", "warn"],
        queued: ["Queued", "warn"],
        retrying: ["Retrying search", "warn"],
        verifying: ["Verifying upload", "warn"],
        needs_review: ["Needs review", "no"],
        failed: ["Failed", "no"],
      };
      const counts = items.reduce((out, item) => {
        out[item.state] = (out[item.state] || 0) + 1;
        return out;
      }, {});
      box.innerHTML = `<div class="row wrap" style="gap:8px;margin-bottom:10px">
        <span class="badge">${Number(counts.uploaded_to_ceipal || 0)} uploaded</span>
        <span class="badge">${Number(counts.already_in_ceipal || 0)} already present</span>
        <span class="badge">${(counts.queued || 0) + (counts.retrying || 0) + (counts.verifying || 0)} pending</span>
        <span class="badge">${Number(counts.needs_review || 0)} need review</span>
        <span class="badge">${Number(counts.failed || 0)} failed</span>
        <span class="cell-sub">Latest ${items.length} attempts</span>
      </div><div class="table-wrap"><table class="table"><thead><tr>
        <th>Candidate</th><th>Location</th><th>Recruiter</th><th>Result</th><th>CEIPAL applicant ID</th><th>When</th><th>Details</th>
      </tr></thead><tbody>${items.length ? items.map(item => {
        const missingEmail = item.state === "failed" && /without an email address|has no email address/i.test(item.error || "");
          const [label, tone] = missingEmail ? ["Email needed", "warn"]
            : (states[item.state] || [item.state || "Unknown", "no"]);
        const detail = item.state === "already_in_ceipal"
          ? `Matched by ${(item.matched_by || []).join(" and ") || "contact"}`
          : missingEmail ? "Add an email and retry. MedHunt needs it to check for duplicates and upload to CEIPAL."
          : item.error || "";
        return `<tr><td><b>${esc(item.candidate_name || "Candidate")}</b><div class="cell-sub">${esc(item.candidate_id || "")}</div></td>
          <td>${esc(item.location || "—")}</td><td>${esc(item.user_email || "Unknown user")}</td>
          <td><span class="status-pill ${tone}">${esc(label)}</span></td><td>${esc(item.applicant_id || "—")}</td>
          <td>${item.created_at ? esc(new Date(item.created_at).toLocaleString()) : "—"}</td><td>${esc(detail || "—")}</td></tr>`;
      }).join("") : `<tr><td colspan="7">No CEIPAL delivery attempts recorded yet.</td></tr>`}</tbody></table></div>`;
    } catch(e) { box.innerHTML = errorState("Could not load CEIPAL activity.", e.message); }
  }

  // The inbox is scoped to the signed-in recruiter. Keep unsent drafts only in memory.
  const inbox = {listSeq:0, threadSeq:0, selected:null, tab:"all", query:"", owner:"",
    drafts:new Map(), sending:new Set(), items:[]};
  const smsLabels = {all:"All",waiting:"Needs reply",answered:"Replied",stopped:"Opted out",received:"Received"};
  function smsTime(value){
    if (!value) return 0;
    const n = Number(value);
    return (Number.isFinite(n) ? n*(n<1e12?1000:1) : Date.parse(value)) || 0;
  }
  function smsDate(value){
    const time = smsTime(value);
    return time ? new Date(time).toLocaleString([], {month:"short",day:"numeric",hour:"numeric",minute:"2-digit"}) : "";
  }
  function smsState(c){
    if (c.status==="opted_out") return "stopped";
    const last = smsTime(c.last_reply_at);
    if (!last) return "received";
    return smsTime(c.last_outbound_at)>last ? "answered" : "waiting";
  }
  function smsTag(c){
    const state = smsState(c);
    return `<span class="contact-tag ${state==="waiting"?"amber":state==="answered"?"mint":state==="stopped"?"grey":""}">${smsLabels[state]}</span>`;
  }
  function smsMine(c){
    return c.assigned_recruiter_id ? String(c.assigned_recruiter_id)===String(S.user.user_id) :
      !!c.assigned_recruiter_email && c.assigned_recruiter_email.toLowerCase()===S.user.email?.toLowerCase();
  }
  const smsOwner = c => smsMine(c) ? "Assigned to you" : c.assigned_recruiter_email ||
    (c.assigned_recruiter_id ? "Assigned to teammate" : "Unassigned");
  const smsName = c => c.candidate_name || "Candidate";
  function smsInitials(c){
    return `<span class="org-initials">${esc(smsName(c).trim().split(/\s+/).slice(0,2).map(s=>s[0]).join("").toUpperCase())}</span>`;
  }
  function refreshInboxAccess(){
    if (S.activePage==="medhuntreplies" && !document.hidden && !$("#sms-refresh").disabled &&
        !inbox.sending.size && !inbox.checking && $("#sms-list")) loadMyMedhuntReplies(true,true);
  }
  document.addEventListener("visibilitychange",refreshInboxAccess);
  window.addEventListener("focus",refreshInboxAccess);

  async function loadMyMedhuntReplies(keep=false,quiet=false){
    const box = $("#my-medhunt-replies");
    const seq = ++inbox.listSeq;
    if (!keep) Object.assign(inbox,{selected:null,tab:"all",query:"",owner:""});
    const wasOpen = keep && box.classList.contains("reading");
    const refresh = $("#sms-refresh");
    inbox.checking=true;
    if (!quiet) refresh.disabled = true;
    refresh.onclick = ()=>loadMyMedhuntReplies(true);
    if (!quiet){
      ++inbox.threadSeq;
      box.innerHTML = loading("Loading candidate replies…");
    }
    try {
      const data = await get("/api/extension/medhunt/my-replies");
      if (seq!==inbox.listSeq || S.activePage!=="medhuntreplies") return;
      const items = (data.items || []).filter(c=>c.assigned_recruiter_id ?
        smsMine(c) : String(c.initiated_by)===String(S.user.user_id))
        .sort((a,b)=>smsTime(b.last_reply_at)-smsTime(a.last_reply_at));
      if (quiet && !data.oversight && JSON.stringify(items)===JSON.stringify(inbox.items)) return;
      ++inbox.threadSeq;
      inbox.items = items;
      if (data.oversight){
        inbox.drafts.clear();
        box.innerHTML=poolEmpty("people-group","Manage replies in Organization",
          "Review SMS conversations and assign unanswered replies from Activity.","sms-overview","Open SMS conversations");
        box.onclick=e=>{
          if (e.target.id==="sms-overview"){
            S.openSmsActivity=true;
            showPage("orgadmin");
          }
        };
        return;
      }
      const ids = new Set(inbox.items.map(c=>c.id));
      for (const id of inbox.drafts.keys()) if (!ids.has(id)) inbox.drafts.delete(id);
      if (!inbox.items.length){
        box.innerHTML = poolEmpty("comments","No candidate replies yet","Replies to your SMS conversations and those assigned to you will appear here.");
        return;
      }
      box.innerHTML = `<div id="sms-tools">
        <nav class="work-tabs" aria-label="Filter by reply status">${["all","waiting","answered","stopped"].map(k=>`<button data-inbox-tab="${k}">
          ${smsLabels[k]} <b>${k==="all"?inbox.items.length:inbox.items.filter(c=>smsState(c)===k).length}</b></button>`).join("")}</nav>
        <select id="sms-owner" aria-label="Assignment"><option value="">All assignments</option><option value="me">Assigned to me</option>
          <option value="none">Started by me · unassigned</option></select>
        </div>
        <div class="sms-layout work-card">
          <aside><div>${contactSearch("sms-search","Search candidates or recruiters")}</div>
            <div id="sms-list" aria-label="Conversations"></div></aside>
          <section id="sms-thread" aria-label="Selected conversation"></section>
        </div>`;
      const search = $("#sms-search"), owner = $("#sms-owner");
      search.value = inbox.query;
      owner.value = inbox.owner;
      search.oninput = owner.onchange = ()=>{inbox.query=search.value;inbox.owner=owner.value;smsList();};
      box.onclick = e=>{
        const b = e.target.closest("button");
        if (!b) return;
        if (b.dataset.inboxTab){inbox.tab=b.dataset.inboxTab;smsList();}
        if (b.id==="sms-reset"){
          inbox.tab="all";
          owner.value=search.value="";
          search.oninput();
        }
        if (b.dataset.threadIndex!=null){
          box.classList.add("reading");
          smsThread(inbox.items[b.dataset.threadIndex]);
          if ($("#sms-back")?.offsetWidth) $("#sms-back").scrollIntoView({block:"start"});
        }
        if (b.id==="sms-back"){
          box.classList.remove("reading");
          $("#sms-list [aria-current=true]")?.focus();
        }
      };
      box.classList.toggle("reading",wasOpen);
      smsList(true);
    } catch(err){
      if (seq!==inbox.listSeq) return;
      ++inbox.threadSeq;
      if ([403,404].includes(err.status)) inbox.drafts.clear();
      inbox.items=[];
      box.innerHTML=workError(err.status===403 ? err.message : "Couldn’t load candidate replies.");
      box.onclick=e=>{if(e.target.closest("[data-work-retry]")) loadMyMedhuntReplies(true);};
    } finally {
      if (seq===inbox.listSeq) {refresh.disabled=false;inbox.checking=false;}
    }
  }
  function smsList(force=false){
    const {items,tab,owner,selected} = inbox;
    const q = inbox.query.trim().toLowerCase(), list = $("#sms-list");
    const matches = [];
    $$("#sms-tools button").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.inboxTab===tab)));
    items.forEach((c,i)=>{
      const assignment = smsMine(c) ? "me" : "none";
      if ((tab==="all" || tab===smsState(c)) && (!owner || owner===assignment) &&
          [smsName(c),smsOwner(c),c.assigned_recruiter_email].some(v=>v?.toLowerCase().includes(q))) matches.push(i);
    });
    if (!matches.length){
      ++inbox.threadSeq;
      inbox.selected=null;
      $("#my-medhunt-replies").classList.remove("reading");
      list.innerHTML=poolEmpty("magnifying-glass","No matches","Try a different name or filter.","sms-reset","Clear filters");
      $("#sms-thread").innerHTML=poolEmpty("comments","No conversation selected","Choose a candidate to view their SMS history.");
      return;
    }
    const first = matches.find(i=>items[i].id===selected) ?? matches[0];
    list.innerHTML = matches.map(i=>{
      const c=items[i];
      return `<button data-thread-index="${i}" aria-current="${i===first}">
        ${smsInitials(c)}<span><strong>${esc(smsName(c))}</strong><small>${esc(smsOwner(c))}</small>
        <span>${smsTag(c)}<time title="Latest candidate reply">${esc(smsDate(c.last_reply_at))}</time></span></span></button>`;
    }).join("");
    if (force || items[first].id!==selected) smsThread(items[first]);
  }
  async function smsThread(c){
    const id = c.id, seq = ++inbox.threadSeq, panel = $("#sms-thread");
    inbox.selected = id;
    $$("#sms-list button[data-thread-index]").forEach(b=>b.setAttribute("aria-current",String(inbox.items[b.dataset.threadIndex].id===id)));
    const back = '<button class="report-link" id="sms-back"><i class="fas fa-arrow-left"></i> All conversations</button>';
    const path = "/api/extension/medhunt/conversations/"+encodeURIComponent(id);
    const active = ()=>seq===inbox.threadSeq && panel.isConnected && S.activePage==="medhuntreplies";
    panel.innerHTML = back+loading("Loading conversation…");
    try {
      const d = await get(path);
      if (!active()) return;
      if (d.assigned_recruiter_id ? !smsMine(d) : String(d.initiated_by)!==String(S.user.user_id)){
        inbox.drafts.delete(id);
        panel.innerHTML=back+workError("This conversation is no longer assigned to you.");
        $("[data-work-retry]",panel).onclick=()=>loadMyMedhuntReplies(true);
        return;
      }
      const stopped = c.status==="opted_out" || d.status==="opted_out";
      const messages = d.messages || [];
      const locked = stopped ? "This candidate opted out of SMS. Replies are disabled." :
        smsState(c)==="answered" ? "You’ve replied. Wait for the candidate’s next message." :
        !d.can_reply ? "SMS replies are unavailable. Check your sender settings with an administrator." :
        !messages.some(m=>m.direction==="inbound") ? "You can reply after the candidate sends a message." : "";
      const who = {...c,...d};
      if (stopped) who.status="opted_out";
      panel.innerHTML = back+`<header>${smsInitials(who)}
        <div><h2>${esc(smsName(who))}</h2><p>${esc([d.candidate_phone,smsOwner(who)].filter(Boolean).join(" · "))}</p></div>
        ${smsTag(who)}</header>
        <div class="sms-history" tabindex="0" aria-label="SMS history">
        ${messages.map(m=>{
          const incoming=m.direction==="inbound";
          const sender=incoming ? smsName(who) : m.sender_user_id===S.user.user_id ? "You" : m.sender_name || "Recruiter";
          return `<div class="sms-message ${incoming?"":"outgoing"}">
            <small>${esc([sender,smsDate(m.created_at || m.created || m.sent_at || m.timestamp)].filter(Boolean).join(" · "))}</small>
            <p>${esc(m.body || "")}</p></div>`;
        }).join("") || "<p>No messages available.</p>"}</div>
        ${locked ? `<div class="sms-locked"><i class="fas fa-lock"></i>${esc(locked)}</div>` :
          `<form id="sms-compose"><textarea class="input" rows="2" maxlength="500" aria-label="SMS reply" placeholder="Write a reply…"></textarea>
            <div><span><i class="far fa-comment-dots"></i> SMS · <span id="sms-count"></span> / 500</span>
              <button class="tp-btn tp-primary" type="submit"><i class="fas fa-paper-plane"></i>Send reply</button></div>
            <p role="alert" hidden></p></form>`}`;
      const history = $(".sms-history",panel);
      const bottom = ()=>{history.scrollTop=history.scrollHeight;};
      bottom();
      requestAnimationFrame(bottom);
      const form=$("#sms-compose");
      if (!form) return;
      const input=$("textarea",form), submit=$("button",form), error=$("[role=alert]",form);
      input.value=inbox.drafts.get(id)?.text || "";
      input.oninput=()=>{
        $("#sms-count").textContent=input.value.length;
        submit.disabled=!input.value.trim() || inbox.sending.has(id);
        if (input.value!==inbox.drafts.get(id)?.text) inbox.drafts.set(id,{text:input.value});
      };
      input.disabled=inbox.sending.has(id);
      input.oninput();
      form.onsubmit=async e=>{
        e.preventDefault();
        if (!active() || !input.value.trim() || inbox.sending.has(id)) return;
        const draft=inbox.drafts.get(id);
        draft.request ||= globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
        inbox.sending.add(id);
        input.disabled=submit.disabled=true;
        error.hidden=true;
        let success=false;
        try {
          await post(path+"/reply",{message:draft.text.trim(),request_id:draft.request});
          inbox.drafts.delete(id);
          success=true;
          toast("SMS sent.",{title:smsName(c)});
        } catch(err){
          if ([403,404].includes(err.status)){
            inbox.drafts.delete(id);
            if (S.activePage==="medhuntreplies") loadMyMedhuntReplies(true);
            toast("Access changed. Refreshing your inbox.",{kind:"info"});
          } else if (active()){error.hidden=false;error.textContent=err.message || "Couldn’t send your reply.";}
          else toast(err.message,{kind:"err",title:"Could not send SMS"});
        } finally {
          inbox.sending.delete(id);
          if (active() && !success){ input.disabled=submit.disabled=false;input.focus(); }
          if (S.activePage==="medhuntreplies"){
            if (success) loadMyMedhuntReplies(true);
            else if (!active() && inbox.selected===id && !inbox.checking && $("#sms-thread")) smsThread(c);
          }
        }
      };
    } catch(err){
      if (!active()) return;
      if ([403,404].includes(err.status)){
        inbox.drafts.delete(id);
        inbox.items=inbox.items.filter(item=>item.id!==id);
        smsList();
        return;
      }
      panel.innerHTML=back+workError("Couldn’t open this conversation.");
      $("[data-work-retry]",panel).onclick=()=>smsThread(c);
    }
  }

  async function openMedhuntBulkAssign(box, employerId){
      const selected = [...box.querySelectorAll("[data-medhunt-select]:checked:enabled")];
    if (!selected.length) return toast("Select at least one replied candidate.", {kind:"err"});
    const firstId = selected[0].dataset.medhuntSelect;
    try {
      const path = medhuntPath(employerId);
      const recruiters = await get(`/api/extension/medhunt/conversations/${firstId}/recruiters${path}`);
      const options = recruiters.items || [];
      if (!options.length) return toast("No active recruiters are available for this organization.", {kind:"err"});
      $("#modal-root").innerHTML = `<div class="modal"><div class="modal-card form-card"><div class="modal-head"><strong>Assign ${selected.length} candidate replies</strong><button class="icon-btn" data-close-modal><i class="fas fa-xmark"></i></button></div><div class="dlg-body"><p>All selected replies will be assigned to this recruiter.</p><label>Recruiter<select class="input" id="medhunt-bulk-recruiter"><option value="">Choose recruiter</option>${options.map(r => `<option value="${esc(r.user_id)}">${esc(r.name || r.email)}</option>`).join("")}</select></label></div><div class="dlg-foot"><button class="btn ghost" data-close-modal>Cancel</button><button class="btn primary" id="medhunt-bulk-confirm">Assign selected</button></div></div></div>`;
      $("#medhunt-bulk-confirm").onclick = async () => {
        const recruiter_user_id = $("#medhunt-bulk-recruiter").value;
        if (!recruiter_user_id) return toast("Choose a recruiter.", {kind:"err"});
        $("#medhunt-bulk-confirm").disabled=true;
        let done = 0, failed = 0;
        for (const row of selected) {
          try {
            await post("/api/extension/medhunt/conversations/assign" + path, {
              conversation_id: row.dataset.medhuntSelect,
              expected_recruiter_id:row.dataset.assigned,
              candidate_id: row.dataset.candidateId,
              recruiter_user_id,
            });
            done++;
          } catch (_) { failed++; }
        }
        $("#modal-root").innerHTML = "";
        toast(failed ? `${done} assigned; ${failed} could not be assigned (check organization membership).` : `${done} candidate replies assigned.`, {title:"Candidate replies", kind:failed ? "err" : "ok"});
        loadMedhuntReplies(employerId ? "#org-medhunt-replies" : "#admin-medhunt-replies", employerId);
      };
    } catch(e) { toast(e.message || "Could not prepare bulk assignment.", {kind:"err"}); }
  }

  async function openMedhuntConversation(button){
    const id = Number(button.dataset.medhuntConversation);
    const employerId = button.dataset.medhuntOrg || "";
    try {
      const path = medhuntPath(employerId);
      const [conversation, recruiters] = await Promise.all([
        get(`/api/extension/medhunt/conversations/${id}${path}`),
        get(`/api/extension/medhunt/conversations/${id}/recruiters${path}`),
      ]);
      const messages = conversation.messages || [];
      const assignable = conversation.can_assign && recruiters.items?.length;
      const notice = conversation.status==="opted_out" ? "This candidate opted out of SMS." :
        !conversation.can_assign ? "Only unanswered replies can be reassigned." :
        !assignable ? "No eligible recruiters are available." : "Only the current recruiter can reply.";
      $("#modal-root").innerHTML = `<div class="modal"><div class="modal-card form-card">
        <div class="modal-head"><strong>${esc(conversation.candidate_name || "Candidate reply")}</strong><button class="icon-btn" data-close-modal><i class="fas fa-xmark"></i></button></div>
        <div class="dlg-body"><div class="msg-bubbles" style="max-height:38vh;overflow:auto">${messages.map(m => `<p><b>${m.direction === "inbound" ? "Candidate" : esc(m.sender_name || "Recruiter")}:</b> ${esc(m.body || "")}</p>`).join("")}</div>
          <p class="muted">${notice}</p>
          ${assignable ? `<label>Assign recruiter<select class="input" id="medhunt-recruiter"><option value="">Choose recruiter</option>${recruiters.items.map(r => `<option value="${esc(r.user_id)}"${r.user_id === conversation.assigned_recruiter_id ? " selected" : ""}>${esc(r.name || r.email)}</option>`).join("")}</select></label>` : ""}</div>
        <div class="dlg-foot"><button class="btn ghost" data-close-modal>Close</button>
          ${assignable ? '<button class="btn primary" id="medhunt-assign">Assign recruiter</button>' : ""}</div>
      </div></div>`;
      if (!assignable) return;
      const assignButton = $("#medhunt-assign");
      assignButton.onclick = async () => {
        const recruiter_user_id = $("#medhunt-recruiter").value;
        if (!recruiter_user_id) return toast("Choose a recruiter.", {kind:"err"});
        try {
          assignButton.disabled=true;
          await post("/api/extension/medhunt/conversations/assign" + medhuntPath(employerId), {
            conversation_id:String(id), candidate_id:String(conversation.candidate_id),
            expected_recruiter_id:String(conversation.assigned_recruiter_id || ""),
            recruiter_user_id,
          });
          $("#modal-root").innerHTML = "";
          toast("Candidate reply assigned.", {title:"Candidate replies"});
          loadMedhuntReplies(employerId ? "#org-medhunt-replies" : "#admin-medhunt-replies", employerId);
        } catch(e) {
          assignButton.disabled=false;
          toast(e.message || "Could not assign recruiter.", {kind:"err"});
        }
      };
    } catch(e) { toast(e.message || "Could not open candidate reply.", {kind:"err"}); }
  }

  async function loadAdminLogins(){
    const tb = $("#admin-login-rows");
    tb.innerHTML = loadingRow(ADMIN_LOGIN_COLS, "Loading login activity…");
    const params = new URLSearchParams({limit:ADMIN.lLimit, offset:ADMIN.lOffset});
    try {
      const data = await get("/api/admin/logins?" + params.toString());
      if (!data.logins.length){
        tb.innerHTML = emptyRow(ADMIN_LOGIN_COLS, "No logins recorded yet.", "", "fa-network-wired");
        renderPager("#admin-login-pager", data, () => loadAdminLogins(), "lOffset");
        return;
      }
      tb.innerHTML = data.logins.map(l => {
        const who = l.name ? `<b>${esc(l.name)}</b><span class="admin-sub">${esc(l.email || "")}</span>`
                           : `<b>${esc((l.email || "unknown").split("@")[0])}</b><span class="admin-sub">${esc(l.email || "")}</span>`;
        const when = l.created_at ? new Date(l.created_at).toLocaleString([], {month:"short", day:"numeric", hour:"numeric", minute:"2-digit"}) : "—";
        const sess = l.active ? `<span class="admin-badge ok">Active</span>` : `<span class="admin-badge">Expired</span>`;
        return `<tr>
          <td class="admin-user-cell">${who}</td>
          <td class="admin-ip">${esc(l.ip || "—")}</td>
          <td>${esc(l.device || "—")}</td>
          <td>${esc(when)}</td>
          <td>${sess}</td>
        </tr>`;
      }).join("");
      renderPager("#admin-login-pager", data, () => loadAdminLogins(), "lOffset");
    } catch(e) {
      tb.innerHTML = errorRow(ADMIN_LOGIN_COLS, "Could not load login activity.");
    }
  }

  const statCard = (label, value, sub="") =>
    `<div class="admin-stat"><span class="admin-stat-val">${esc(value)}</span>`
    + `<span class="admin-stat-label">${esc(label)}</span>`
    + (sub ? `<span class="admin-stat-sub">${esc(sub)}</span>` : "") + `</div>`;
  const statGroup = (title, cards) =>
    `<div class="admin-stat-group"><h3>${esc(title)}</h3><div class="admin-stat-row">${cards.join("")}</div></div>`;

  async function loadAdminApiMonitor(){
    const box = $("#admin-api-monitor");
    if (!box || ADMIN.tab !== "overview") return;
    try {
      const [data, backfill] = await Promise.all([
        get("/api/extension/medhunt/api-monitor"),
        get("/api/admin/contact-backfill").catch(e => ({error:e.message})),
      ]);
      const q = data.lookup_provider;
      const nf = n => Number(n || 0).toLocaleString();
      box.innerHTML = (q ? statGroup("Quick Sourcer lookups · live", [
        statCard("Requests sent now", nf(q.active), "Medhunt1 requests to Quick Sourcer"),
        statCard("Waiting in Medhunt1", nf(q.queued), q.processing ? `${nf(q.processing)} extension lookups processing` : "extension lookups waiting"),
        statCard("Medhunt1 worker limit", nf(q.concurrency_limit), "Not Quick Sourcer's available slots"),
        statCard("Started in 5 minutes", nf(q.started_5m), q.search_pool ? `${q.search_pool} search pool` : ""),
        statCard("Completed in 5 minutes", nf(q.completed_5m)),
        statCard("Failed in 5 minutes", nf(q.failed_5m), q.configured ? "provider configured" : "provider not configured"),
      ]) : errorState("Quick Sourcer provider metrics unavailable.", data.provider_error || ""))
      + `<p class="muted small">Refreshes about every 5 seconds. These counts come from Medhunt1; Quick Sourcer's own capacity and queue are not available here. A free Medhunt1 worker does not guarantee a free slot at Quick Sourcer.</p>`
      + (backfill.error ? errorState("Neon contact enrichment metrics unavailable.", backfill.error) : statGroup("Neon contact enrichment", [
        statCard("Contactless eligible", nf(backfill.eligible_contactless), backfill.schedule || ""),
        statCard("Waiting", nf(backfill.queued), `${nf(backfill.processing)} processing`),
        statCard("Enriched", nf(backfill.enriched), `${nf(backfill.enriched_24h)} today · ${nf(backfill.enriched_7d)}/7d`),
        statCard("Not found", nf(backfill.not_found), "eligible for retry after cooldown"),
        statCard("Failed", nf(backfill.failed), "temporary failures retry automatically"),
      ]));
    } catch(e) {
      box.innerHTML = errorState("Could not load extension API activity.", e.message || "");
    } finally {
      if (ADMIN.tab === "overview") {
        adminApiMonitorTimer = setTimeout(loadAdminApiMonitor, 5000);
      }
    }
  }

  async function loadAdminOverview(){
    const box = $("#admin-stats");
    box.innerHTML = loading("Loading platform overview…");
    try {
      const o = await get("/api/admin/overview");
      const u = o.users, c = o.content, b = o.billing;
      const nf = n => (n == null ? "—" : Number(n).toLocaleString());
      box.innerHTML =
        statGroup("Users", [
          statCard("Total users", nf(u.total), `${nf(u.active)} active`),
          statCard("Job seekers", nf(u.job_seekers)),
          statCard("Recruiters", nf(u.recruiters)),
          statCard("Admins", nf(u.admins)),
          statCard("Suspended", nf(u.suspended)),
          statCard("New this week", nf(u.new_7d), `${nf(u.new_24h)} today · ${nf(u.new_30d)}/30d`),
        ])
        + statGroup("Content", [
          statCard("Providers", `${c.profiles_estimated ? "≈" : ""}${nf(c.profiles)}`, `${c.profiles_estimated ? "≈" : ""}${nf(c.profiles_listable)} listable`),
          statCard("Jobs", nf(c.jobs), `${nf(c.jobs_active)} active · ${nf(c.jobs_featured)} featured`),
          statCard("Organizations", nf(c.organizations), `${nf(c.organizations_verified)} verified`),
          statCard("Applications", nf(c.applications)),
          statCard("Messages", nf(c.messages)),
        ])
        + statGroup("Billing · credits", [
          statCard("Credits in circulation", nf(b.credit_balance)),
          statCard("Credits spent", nf(b.credit_spent), "lifetime reveals"),
          statCard("Credits granted", nf(b.credit_granted), "lifetime"),
        ])
        + (o.recent_signups && o.recent_signups.length ? `<div class="admin-stat-group"><h3>Recent signups</h3>
          <div class="admin-recent">${o.recent_signups.map(s => `<div class="admin-recent-row">
            <span class="admin-recent-email">${esc(s.email)}</span>
            <span class="admin-badge">${esc(ROLE_LABEL[s.role] || s.role)}</span>
            <span class="admin-sub">${esc(adminDate(s.created_at))}</span></div>`).join("")}</div></div>` : "");
    } catch(e) {
      box.innerHTML = errorState("Could not load the overview.", e.message || "");
    }
  }

  async function loadAdminUsers(){
    const tb = $("#admin-user-rows");
    tb.innerHTML = loadingRow(ADMIN_COLS, "Loading users…");
    const q = clean($("#admin-user-q").value);
    const role = $("#admin-user-role").value;
    const status = $("#admin-user-status").value;
    const params = new URLSearchParams({limit:ADMIN.uLimit, offset:ADMIN.uOffset});
    if (q) params.set("q", q);
    if (role) params.set("role", role);
    if (status) params.set("status", status);
    try {
      const data = await get("/api/admin/users?" + params.toString());
      if (!data.users.length){
        tb.innerHTML = emptyRow(ADMIN_COLS, "No users match.", "Try clearing the filters.", "fa-user-slash");
        renderPager("#admin-user-pager", data, () => loadAdminUsers(), "uOffset");
        return;
      }
      tb.innerHTML = data.users.map(adminUserRow).join("");
      renderPager("#admin-user-pager", data, () => loadAdminUsers(), "uOffset");
    } catch(e) {
      tb.innerHTML = errorRow(ADMIN_COLS, "Could not load users.");
    }
  }

  function adminUserRow(u){
    const name = u.name ? `<b>${esc(u.name)}</b><span class="admin-sub">${esc(u.email)}</span>`
                        : `<b>${esc(u.email.split("@")[0])}</b><span class="admin-sub">${esc(u.email)}</span>`;
    const verified = u.email_verified ? "" : ` <span class="admin-flag" title="Email not verified"><i class="fas fa-circle-exclamation"></i></span>`;
    const statusCls = u.status === "active" ? "ok" : (u.status === "suspended" ? "err" : "warn");
    const roleSel = u.is_self ? ROLE_LABEL[u.role] || u.role
      : `<select class="admin-mini-sel" data-admin-role="${esc(u.user_id)}">`
        + ["job_seeker","recruiter","employer","admin"].map(r =>
            `<option value="${r}"${r === u.role ? " selected" : ""}>${ROLE_LABEL[r]}</option>`).join("")
        + `</select>`;
    let action;
    if (u.is_self) action = `<span class="admin-you">You</span>`;
    else if (u.status === "suspended")
      action = `<button class="btn ghost small" data-admin-activate="${esc(u.user_id)}"><i class="fas fa-unlock"></i>Reactivate</button>`;
    else
      action = `<button class="btn ghost small danger" data-admin-suspend="${esc(u.user_id)}"><i class="fas fa-ban"></i>Suspend</button>`;
    return `<tr>
      <td class="admin-user-cell">${name}${verified}</td>
      <td>${roleSel}</td>
      <td><span class="admin-badge ${statusCls}">${STATUS_LABEL[u.status] || u.status}</span></td>
      <td><input type="checkbox" data-admin-ats="ceipal" data-user-id="${esc(u.user_id)}"${u.medhunt_ceipal_enabled ? " checked" : ""} aria-label="Send ${esc(u.email)} candidates to CEIPAL"></td>
      <td><input type="checkbox" data-admin-ats="nexus" data-user-id="${esc(u.user_id)}"${u.medhunt_nexus_enabled ? " checked" : ""} aria-label="Send ${esc(u.email)} candidates to Nexus"></td>
      <td>${u.credit_balance == null ? "—" : Number(u.credit_balance).toLocaleString()}</td>
      <td>${u.last_login_at ? adminDate(u.last_login_at) : "Never"}</td>
      <td class="admin-ip">${esc(u.last_ip || "—")}</td>
      <td>${adminDate(u.created_at)}</td>
      <td class="td-actions"><button class="btn ghost small" data-admin-user="${esc(u.user_id)}"><i class="fas fa-sliders"></i>Manage</button>${action}</td>
    </tr>`;
  }

  async function adminUpdateUser(userId, body){
    try {
      await patch(`/api/admin/users/${userId}`, body);
      toast("User updated.", {title:"Admin"});
      loadAdminUsers();
    } catch(e) {
      toast(e.message || "Could not update the user.", {title:"Update failed", kind:"err"});
      loadAdminUsers();   // revert any optimistic select change
    }
  }

  async function loadAdminOrgs(){
    const tb = $("#admin-org-rows");
    tb.innerHTML = loadingRow(ADMIN_ORG_COLS, "Loading organizations…");
    const q = clean($("#admin-org-q").value);
    const params = new URLSearchParams({limit:ADMIN.oLimit, offset:ADMIN.oOffset});
    if (q) params.set("q", q);
    try {
      const data = await get("/api/admin/organizations?" + params.toString());
      if (!data.organizations.length){
        tb.innerHTML = emptyRow(ADMIN_ORG_COLS, "No organizations yet.", "", "fa-hospital");
        renderPager("#admin-org-pager", data, () => loadAdminOrgs(), "oOffset");
        return;
      }
      tb.innerHTML = data.organizations.map(o => {
        const loc = [o.city, o.state_code].filter(Boolean).join(", ") || "—";
        const verified = o.is_verified ? ` <i class="fas fa-circle-check admin-verified" title="Verified"></i>` : "";
        return `<tr>
          <td><b>${esc(o.org_name)}</b>${verified}</td>
          <td>${esc(o.org_type || "—")}</td>
          <td>${esc(loc)}</td>
          <td class="admin-sub">${esc(o.owner_email || "—")}</td>
          <td><b>${Number(o.credits || 0).toLocaleString()}</b></td>
          <td>${Number(o.members).toLocaleString()}</td>
          <td>${Number(o.jobs).toLocaleString()} <span class="admin-sub">(${Number(o.jobs_active).toLocaleString()} active)</span></td>
          <td>${adminDate(o.created_at)}</td>
          <td class="td-actions"><button class="btn ghost small" data-admin-org="${esc(o.employer_id)}"><i class="fas fa-sliders"></i>Manage</button></td>
        </tr>`;
      }).join("");
      renderPager("#admin-org-pager", data, () => loadAdminOrgs(), "oOffset");
    } catch(e) {
      tb.innerHTML = errorRow(ADMIN_ORG_COLS, "Could not load organizations.");
    }
  }

  // ---- Admin: jobs moderation ----------------------------------------------
  async function loadAdminJobs(){
    const tb = $("#admin-job-rows");
    tb.innerHTML = loadingRow(ADMIN_JOB_COLS, "Loading jobs…");
    const q = clean($("#admin-job-q").value), status = $("#admin-job-status").value;
    const params = new URLSearchParams({limit:ADMIN.jLimit, offset:ADMIN.jOffset});
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    try {
      const data = await get("/api/admin/jobs?" + params.toString());
      if (!data.jobs.length){
        tb.innerHTML = emptyRow(ADMIN_JOB_COLS, "No jobs match.", "", "fa-briefcase");
        renderPager("#admin-job-pager", data, () => loadAdminJobs(), "jOffset");
        return;
      }
      tb.innerHTML = data.jobs.map(adminJobRow).join("");
      renderPager("#admin-job-pager", data, () => loadAdminJobs(), "jOffset");
    } catch(e) { tb.innerHTML = errorRow(ADMIN_JOB_COLS, "Could not load jobs."); }
  }
  function adminJobRow(j){
    const statusCls = j.status === "active" ? "ok" : (j.status === "closed" ? "err" : "warn");
    const feat = j.is_featured ? `<i class="fas fa-star admin-featured" title="Featured"></i> ` : "";
    const featBtn = j.is_featured
      ? `<button class="btn ghost small" data-admin-job-unfeature="${esc(j.job_id)}" title="Remove from featured"><i class="fas fa-star"></i></button>`
      : `<button class="btn ghost small" data-admin-job-feature="${esc(j.job_id)}" title="Feature this job"><i class="far fa-star"></i></button>`;
    const statusBtn = j.status === "active"
      ? `<button class="btn ghost small" data-admin-job-pause="${esc(j.job_id)}">Pause</button>`
      : `<button class="btn ghost small" data-admin-job-activate="${esc(j.job_id)}">Activate</button>`;
    return `<tr>
      <td class="admin-user-cell">${feat}<b>${esc(j.title)}</b><span class="admin-sub">${esc(j.specialty || j.source || "")}</span></td>
      <td>${esc(j.org_name || "—")}</td>
      <td>${esc(j.location || "—")}</td>
      <td><span class="admin-badge ${statusCls}">${esc(j.status)}</span></td>
      <td>${Number(j.applications || 0).toLocaleString()}</td>
      <td>${adminDate(j.created_at)}</td>
      <td class="td-actions">${featBtn}${statusBtn}<button class="btn ghost small danger" data-admin-job-delete="${esc(j.job_id)}" title="Delete job"><i class="fas fa-trash"></i></button></td>
    </tr>`;
  }
  async function adminModerateJob(jobId, body){
    try { await patch(`/api/admin/jobs/${jobId}`, body); loadAdminJobs(); }
    catch(e) { toast(e.message || "Could not update the job.", {title:"Job", kind:"err"}); }
  }
  async function adminDeleteJob(jobId){
    const ok = await confirmDialog({title:"Delete this job?",
      body:"This permanently deletes the job and its applications. This cannot be undone.",
      confirm:"Delete", danger:true});
    if (!ok) return;
    try { await del(`/api/admin/jobs/${jobId}`); toast("Job deleted.", {title:"Jobs"}); loadAdminJobs(); }
    catch(e) { toast(e.message || "Could not delete the job.", {title:"Delete failed", kind:"err"}); }
  }

  // ---- Admin: audit log ----------------------------------------------------
  async function loadAdminAudit(){
    const tb = $("#admin-audit-rows");
    tb.innerHTML = loadingRow(ADMIN_AUDIT_COLS, "Loading audit log…");
    const params = new URLSearchParams({limit:ADMIN.auLimit, offset:ADMIN.auOffset});
    try {
      const data = await get("/api/admin/audit?" + params.toString());
      if (!data.logs.length){
        tb.innerHTML = emptyRow(ADMIN_AUDIT_COLS, "No admin actions yet.", "", "fa-clock-rotate-left");
        renderPager("#admin-audit-pager", data, () => loadAdminAudit(), "auOffset");
        return;
      }
      tb.innerHTML = data.logs.map(l => {
        const action = (l.action || "").replace("admin.", "").replace(/_/g, " ");
        const when = l.created_at ? new Date(l.created_at).toLocaleString([], {month:"short", day:"numeric", hour:"numeric", minute:"2-digit"}) : "—";
        const meta = l.meta && Object.keys(l.meta).length
          ? Object.entries(l.meta).map(([k, v]) => `${k}: ${v}`).join(", ") : "";
        const target = [l.entity_type, l.entity_id ? l.entity_id.slice(0, 8) : ""].filter(Boolean).join(" ");
        return `<tr>
          <td><b>${esc(action)}</b></td>
          <td class="admin-sub">${esc(l.actor || "—")}</td>
          <td class="admin-sub">${esc(target || "—")}</td>
          <td class="admin-sub">${esc(meta)}</td>
          <td>${esc(when)}</td>
        </tr>`;
      }).join("");
      renderPager("#admin-audit-pager", data, () => loadAdminAudit(), "auOffset");
    } catch(e) { tb.innerHTML = errorRow(ADMIN_AUDIT_COLS, "Could not load the audit log."); }
  }

  // ---- Admin: detail modals + actions --------------------------------------
  function adminModal(title, bodyHtml){
    $("#modal-root").innerHTML = `<div class="modal"><div class="modal-card admin-modal">
      <div class="modal-head"><strong>${esc(title)}</strong>
        <button class="icon-btn" data-close-modal><i class="fas fa-xmark"></i></button></div>
      <div class="modal-body" id="admin-modal-body">${bodyHtml}</div>
    </div></div>`;
  }

  async function adminAdjustCredits({title, sign, url, after}){
    const v = await formDialog({title, submit: sign > 0 ? "Grant" : "Deduct",
      fields:[
        {name:"amount", label:"Amount (credits)", type:"number", required:true, value:"10"},
        {name:"note", label:"Note (optional)", wide:true, placeholder:"Reason for this adjustment"},
      ]});
    if (!v) return;
    const amt = Math.abs(parseInt(v.amount, 10) || 0) * sign;
    if (!amt){ toast("Enter a non-zero amount.", {kind:"err"}); return; }
    try {
      const r = await post(url, {amount: amt, note: v.note || null});
      toast(`Balance is now ${Number(r.balance).toLocaleString()} credits.`, {title:"Credits updated"});
      if (after) after();
    } catch(e){ toast(e.message || "Could not adjust credits.", {title:"Credits", kind:"err"}); }
  }

  async function openAdminUser(userId){
    adminModal("User", loading("Loading user…"));
    try {
      const u = await get(`/api/admin/users/${userId}`);
      const orgs = (u.organizations || []).map(o =>
        `<span class="admin-badge">${esc(o.org_name)} · ${esc(o.role)}</span>`).join(" ")
        || `<span class="admin-sub">Not in any organization</span>`;
      const logins = (u.recent_logins || []).map(l =>
        `<div class="admin-recent-row"><span class="admin-ip">${esc(l.ip || "—")}</span>
          <span class="admin-sub">${esc(adminDate(l.created_at))}</span>
          ${l.active ? `<span class="admin-badge ok">active</span>` : ""}</div>`).join("")
        || `<span class="admin-sub">No logins recorded</span>`;
      $("#admin-modal-body").innerHTML = `
        <div class="admin-detail">
          <div class="admin-detail-head">
            <div><h3>${esc(u.name || u.email.split("@")[0])}</h3><div class="admin-sub">${esc(u.email)}</div></div>
            <span class="admin-badge ${u.status === "active" ? "ok" : (u.status === "suspended" ? "err" : "warn")}">${esc(u.status)}</span>
          </div>
          <div class="admin-detail-grid">
            <div><label>Role</label><div>${esc(ROLE_LABEL[u.role] || u.role)}</div></div>
            <div><label>Email verified</label><div>${u.email_verified ? "Yes" : `No <button class="btn ghost small" id="au-verify">Verify now</button>`}</div></div>
            <div><label>Joined</label><div>${esc(adminDate(u.created_at))}</div></div>
            <div><label>Last IP</label><div class="admin-ip">${esc(u.last_ip || "—")}</div></div>
          </div>
          <div class="admin-credit-box">
            <div><span class="admin-stat-val">${Number(u.credits.balance).toLocaleString()}</span>
              <span class="admin-stat-label">Credits</span>
              <span class="admin-sub">${Number(u.credits.lifetime_granted).toLocaleString()} granted · ${Number(u.credits.lifetime_spent).toLocaleString()} spent</span></div>
            <div class="admin-credit-actions">
              <button class="btn ghost small" id="au-grant"><i class="fas fa-plus"></i>Grant</button>
              <button class="btn ghost small" id="au-deduct"><i class="fas fa-minus"></i>Deduct</button>
            </div>
          </div>
          <div class="admin-credit-box">
            <div><b>Medhunt candidate delivery</b><div class="admin-sub">Choose one destination. Unassigned recruiters use Nexus.</div></div>
            <div class="admin-credit-actions">
              <label><input type="checkbox" id="au-ceipal"${u.medhunt_ceipal_enabled ? " checked" : ""}> CEIPAL</label>
              <label><input type="checkbox" id="au-nexus"${u.medhunt_nexus_enabled ? " checked" : ""}> Nexus</label>
              <button class="btn ghost small" id="au-save-routing">Save</button>
            </div>
          </div>
          <div><label>Organizations</label><div class="admin-chips">${orgs}</div></div>
          <div><label>Recent logins</label><div class="admin-recent">${logins}</div></div>
        </div>`;
      const vbtn = $("#au-verify");
      if (vbtn) vbtn.onclick = async () => {
        try { await post(`/api/admin/users/${userId}/verify`, {}); toast("Email verified.", {title:"User"});
          openAdminUser(userId); loadAdminUsers(); }
        catch(e){ toast(e.message || "Failed.", {kind:"err"}); }
      };
      const ceipalRoute = $("#au-ceipal");
      const nexusRoute = $("#au-nexus");
      ceipalRoute.onchange = () => { if (ceipalRoute.checked) nexusRoute.checked = false; };
      nexusRoute.onchange = () => { if (nexusRoute.checked) ceipalRoute.checked = false; };
      $("#au-save-routing").onclick = async () => {
        try {
          await patch(`/api/admin/users/${userId}`, {
            medhunt_ceipal_enabled: $("#au-ceipal").checked,
            medhunt_nexus_enabled: $("#au-nexus").checked,
          });
          toast("Candidate delivery routing saved.", {title:"Medhunt"});
          openAdminUser(userId); loadAdminUsers();
        } catch(e) { toast(e.message || "Could not save routing.", {title:"Medhunt", kind:"err"}); }
      };
      $("#au-grant").onclick = () => adminAdjustCredits({title:`Grant credits · ${u.email}`, sign:1,
        url:`/api/admin/users/${userId}/credits`, after:() => openAdminUser(userId)});
      $("#au-deduct").onclick = () => adminAdjustCredits({title:`Deduct credits · ${u.email}`, sign:-1,
        url:`/api/admin/users/${userId}/credits`, after:() => openAdminUser(userId)});
    } catch(e){ $("#admin-modal-body").innerHTML = errorState("Could not load the user.", e.message || ""); }
  }

  async function openAdminOrg(orgId){
    adminModal("Organization", loading("Loading organization…"));
    try {
      const o = await get(`/api/admin/organizations/${orgId}`);
      const members = (o.members || []).map(m => `<tr>
        <td>${esc(m.name || m.email || "—")}<div class="admin-sub">${esc(m.email || "")}</div></td>
        <td>${m.is_owner ? `<span class="admin-badge accent">Owner</span>`
          : `<select class="admin-mini-sel" data-org-member-role="${esc(m.user_id)}">${
              ["recruiter", "manager", "admin"].map(r => `<option value="${r}"${r === m.role ? " selected" : ""}>${r}</option>`).join("")
            }</select>`}</td>
        <td class="td-actions">${m.is_owner ? "" : `<button class="btn ghost small danger" data-org-member-remove="${esc(m.user_id)}" title="Remove from org"><i class="fas fa-user-minus"></i></button>`}</td>
      </tr>`).join("");
      const teams = (o.teams || []).map(t => `<tr>
        <td><b>${esc(t.name)}</b><div class="admin-sub">${esc(t.status || "active")}</div></td>
        <td>${t.quick_sourcer_average_response_ms_5m == null ? "—" : `${Number(t.quick_sourcer_average_response_ms_5m).toLocaleString()} ms`}<div class="admin-sub">${Number(t.quick_sourcer_requests_5m || 0)} requests · last 5 min</div></td>
        <td><label><input type="checkbox" data-admin-qs-team="${esc(t.team_id)}"${t.quick_sourcer_dedicated ? " checked" : ""}> Dedicated pool</label></td>
      </tr>`).join("");
      $("#admin-modal-body").innerHTML = `
        <div class="admin-detail">
          <div class="admin-detail-head">
            <div><h3>${esc(o.org_name)} ${o.is_verified ? `<i class="fas fa-circle-check admin-verified"></i>` : ""}</h3>
              <div class="admin-sub">${esc(o.org_type || "—")} · ${esc([o.city, o.state_code].filter(Boolean).join(", ") || "—")} · owner ${esc(o.owner_email || "—")}</div></div>
          </div>
          <div class="admin-detail-grid">
            <div><label>Jobs</label><div>${Number(o.jobs).toLocaleString()} <span class="admin-sub">(${Number(o.jobs_active).toLocaleString()} active)</span></div></div>
            <div><label>Plan</label><div>${esc(o.subscription_tier)}</div></div>
            <div><label>Verified</label><div><button class="btn ghost small" id="ao-verify">${o.is_verified ? "Un-verify" : "Verify"}</button></div></div>
            <div><label>Owner credits</label><div>${Number(o.owner_credits).toLocaleString()} <button class="btn ghost small" id="ao-grant"><i class="fas fa-plus"></i>Grant</button></div></div>
          </div>
          <div class="admin-members">
            <div class="admin-members-head"><label>Team Quick Sourcer settings</label></div>
            <p class="admin-sub">Dedicated routing requires a Search Endpoint marked Dedicated in Hub Settings.</p>
            <div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Team</th><th>Average response</th><th>Pool</th></tr></thead><tbody>${teams || `<tr><td colspan="3">No organization teams configured.</td></tr>`}</tbody></table></div>
          </div>
          <div class="admin-members">
            <div class="admin-members-head"><label>Members</label><button class="btn ghost small" id="ao-add-member"><i class="fas fa-user-plus"></i>Add member</button></div>
            <div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Member</th><th>Org role</th><th></th></tr></thead><tbody>${members}</tbody></table></div>
          </div>
        </div>`;
      $("#ao-verify").onclick = async () => {
        try { await patch(`/api/admin/organizations/${orgId}`, {is_verified: !o.is_verified});
          toast("Organization updated.", {title:"Organization"}); openAdminOrg(orgId); loadAdminOrgs(); }
        catch(e){ toast(e.message || "Failed.", {kind:"err"}); }
      };
      $("#ao-grant").onclick = () => adminAdjustCredits({title:`Grant credits · ${o.org_name}`, sign:1,
        url:`/api/admin/organizations/${orgId}/credits`, after:() => openAdminOrg(orgId)});
      $$("#admin-modal-body [data-admin-qs-team]").forEach(input => input.onchange = async () => {
        const teamId = input.dataset.adminQsTeam;
        try {
          await patch(`/api/admin/organizations/${orgId}/teams/${teamId}`, {
            quick_sourcer_dedicated: input.checked,
          });
          toast("Team Quick Sourcer setting saved.", {title:"Quick Sourcer"});
          openAdminOrg(orgId);
        } catch(e) {
          input.checked = !input.checked;
          toast(e.message || "Could not update the team's Quick Sourcer setting.", {title:"Quick Sourcer", kind:"err"});
        }
      });
      $("#ao-add-member").onclick = () => adminAddMember(orgId);
      $$("#admin-modal-body [data-org-member-role]").forEach(s => s.onchange = async () => {
        try { await patch(`/api/admin/organizations/${orgId}/members/${s.dataset.orgMemberRole}`, {role: s.value});
          toast("Member role updated.", {title:"Member"}); }
        catch(e){ toast(e.message || "Failed.", {kind:"err"}); openAdminOrg(orgId); }
      });
      $$("#admin-modal-body [data-org-member-remove]").forEach(b => b.onclick = async () => {
        try { await del(`/api/admin/organizations/${orgId}/members/${b.dataset.orgMemberRemove}`);
          toast("Member removed.", {title:"Member"}); openAdminOrg(orgId); }
        catch(e){ toast(e.message || "Failed.", {kind:"err"}); }
      });
    } catch(e){ $("#admin-modal-body").innerHTML = errorState("Could not load the organization.", e.message || ""); }
  }

  async function adminAddMember(orgId){
    const v = await formDialog({title:"Add member to organization",
      intro:"The user must already have a MedHunt account. They'll be promoted to a recruiter account so they can use the workspace.",
      submit:"Add member",
      fields:[
        {name:"email", label:"User email", type:"email", required:true, wide:true, placeholder:"person@agency.com"},
        {name:"role", label:"Org role", type:"select", value:"recruiter", options:[
          {value:"recruiter", label:"Member — use the tools"},
          {value:"manager", label:"Manager — manage members"},
          {value:"admin", label:"Admin — manage roles & billing"}]},
      ]});
    if (!v) return;
    try { await post(`/api/admin/organizations/${orgId}/members`, {email:v.email.trim(), role:v.role});
      toast("Member added.", {title:"Organization"}); openAdminOrg(orgId); }
    catch(e){ toast(e.status === 404 ? "No user with that email." : (e.status === 409 ? "That user is already a member." : (e.message || "Could not add member.")),
      {title:"Add failed", kind:"err"}); }
  }

  async function adminNewOrg(){
    const v = await formDialog({title:"New organization",
      intro:"Leave owner email blank to own it yourself, or enter an existing user's email to make them the owner.",
      submit:"Create organization",
      fields:[
        {name:"org_name", label:"Organization name", required:true, wide:true, placeholder:"Radixsol Staffing"},
        {name:"org_type", label:"Type", type:"select", value:"agency", options:[
          {value:"agency", label:"Staffing agency"}, {value:"hospital", label:"Hospital"},
          {value:"health_system", label:"Health system"}, {value:"clinic", label:"Clinic"}]},
        {name:"owner_email", label:"Owner email (optional)", type:"email", wide:true, placeholder:"an existing user's email"},
      ]});
    if (!v) return;
    try {
      const r = await post("/api/admin/organizations", {org_name:v.org_name.trim(), org_type:v.org_type,
        owner_email: v.owner_email ? v.owner_email.trim() : null});
      toast("Organization created.", {title:"Admin"});
      loadAdminOrgs();
      openAdminOrg(r.employer_id);
    } catch(e){ toast(e.status === 404 ? "No user with that owner email." : (e.message || "Could not create the organization."),
      {title:"Create failed", kind:"err"}); }
  }

  function renderPager(sel, data, reload, offsetKey){
    const el = $(sel);
    if (!el) return;
    const {total, limit, offset} = data;
    const from = total ? offset + 1 : 0, to = Math.min(offset + limit, total);
    const prevDis = offset <= 0 ? " disabled" : "";
    const nextDis = offset + limit >= total ? " disabled" : "";
    el.innerHTML = `<span class="admin-pager-info">${from}–${to} of ${total.toLocaleString()}</span>`
      + `<button class="btn ghost small" data-pg="prev"${prevDis}><i class="fas fa-chevron-left"></i>Prev</button>`
      + `<button class="btn ghost small" data-pg="next"${nextDis}>Next<i class="fas fa-chevron-right"></i></button>`;
    el.querySelector('[data-pg="prev"]').onclick = () => { ADMIN[offsetKey] = Math.max(0, offset - limit); reload(); };
    el.querySelector('[data-pg="next"]').onclick = () => { if (offset + limit < total){ ADMIN[offsetKey] = offset + limit; reload(); } };
  }

  function jobRow(j){
    const loc = [j.city,j.state_code].filter(Boolean).join(", ") || "Flexible";
    // Show the real range, not just a ceiling — pay transparency is the hook.
    const payUnit = j.pay_unit === "hourly" ? "/hr" : "";
    const pay = j.pay_rate_max
      ? (j.pay_rate_min && Math.round(j.pay_rate_min) !== Math.round(j.pay_rate_max)
          ? `$${Math.round(j.pay_rate_min)}–$${Math.round(j.pay_rate_max)}${payUnit}`
          : `$${Math.round(j.pay_rate_max)}${payUnit}`)
      : "";
    // Agencies file one req per seat; the list is grouped, so say how many.
    const seats = (j.openings || 1) > 1 ? `<span class="badge accent openings">${j.openings} openings</span>` : "";
    const fit = j.fit_score > 0 ? `<span class="fit-badge">match</span>` : "";
    const sub = [j.facility, loc].filter(Boolean).join(" · ");
    return `<tr>
      <td>
        <div class="cell-name"><button class="linklike" data-jobview="${esc(j.job_id)}">${esc(j.title)}</button>${j.is_urgent ? `<span class="badge coral">Urgent</span>` : ""}${seats}${fit}</div>
        <div class="cell-sub">${esc(sub)}</div>
      </td>
      <td>${j.job_type ? `<span class="badge accent">${esc(j.job_type)}</span>` : `<span class="cell-none">—</span>`}</td>
      <td>${j.specialty ? `<span class="badge">${esc(j.specialty)}</span>` : `<span class="cell-none">—</span>`}</td>
      <td>${pay ? `<strong>${esc(pay)}</strong>` : `<span class="cell-none">—</span>`}</td>
      <td class="td-actions">${isRecruiter()
        ? `<button class="btn small primary" data-source="${j.job_id}" title="Find matching candidates"><i class="fas fa-bolt"></i>Source</button>`
        : `<button class="btn small" data-jobview="${j.job_id}">View</button><button class="btn small primary" data-apply="${j.job_id}">Apply</button>`}</td>
    </tr>`;
  }

  // Each panel can finish independently. Discard late responses after navigation.
  let dashboardRequest = 0;
  function dashEmpty(icon, heading, detail, label, page){
    return `<div class="dash-empty"><i class="fas fa-${icon}" aria-hidden="true"></i>
      <strong>${esc(heading)}</strong><p>${esc(detail)}</p>
      <button class="dash-link" data-page="${page}">${esc(label)} <i class="fas fa-arrow-right" aria-hidden="true"></i></button></div>`;
  }
  function dashItem(icon, title, detail, action, tail = null){
    return `<button class="dash-item" ${action}>
      <span class="dash-symbol"><i class="fas fa-${icon}" aria-hidden="true"></i></span>
      <span class="dash-copy"><strong>${esc(title)}</strong><small>${esc(detail)}</small></span>
      ${tail ?? '<i class="fas fa-chevron-right" aria-hidden="true"></i>'}</button>`;
  }
  function dashJob(j, saved = false){
    const id = esc(j.job_id);
    const loc = [j.city, j.state_code].filter(Boolean).join(", ");
    const type = JOB_TYPE_OPTIONS.find(([k]) => k === j.job_type)?.[1];
    const status = j.status && j.status !== "active" ? j.status : "";
    const rates = [...new Set([j.pay_rate_min, j.pay_rate_max].filter(n => Number(n) > 0).map(Number))];
    const unit = {hourly:"/hr", weekly:"/wk", annual:"/yr"}[j.pay_unit] || "";
    const pay = rates.length ? rates.map(n => "$" + n.toLocaleString("en-US")).join("–") + unit : "";
    const detail = [loc, type, pay, status].filter(Boolean).join(" · ");
    if (saved) return dashItem("bookmark", j.title, detail, `data-jobview="${id}"`);
    const urgent = j.is_urgent ? '<span class="dash-urgent">Urgent</span>' : "";
    const source = isRecruiter()
      ? `<button class="dash-source" data-source="${id}" aria-label="Source candidates for ${esc(j.title)}">Source <i class="fas fa-arrow-right" aria-hidden="true"></i></button>`
      : "";
    const item = dashItem("briefcase", j.title, detail, `data-jobview="${id}"`, urgent || (source ? "" : null));
    return `<div class="dash-row">${item}${source}</div>`;
  }
  function setDashSavedCount(count, expand = false){
    const button = $("#dash-saved-all");
    button.hidden = count <= 4;
    button.dataset.count = String(count);
    button.setAttribute("aria-expanded", String(expand));
    button.textContent = expand ? "Show less" : `View all (${count})`;
    $("#dash-saved").classList.toggle("is-expanded", expand);
  }
  function renderDashboardSearches(){
    if (!isRecruiter() || S.activePage !== "dashboard") return;
    const list = S.searches.filter(s => s.kind === "providers");
    setDashSavedCount(list.length, $("#dash-saved-all").getAttribute("aria-expanded") === "true");
    $("#dash-saved").innerHTML = list.length ? list.map(s => {
      const count = s.new_matches > 0 ? `<span class="dash-growth">+${esc(s.new_matches)} new</span>` : null;
      return dashItem("magnifying-glass", s.name, describeSearch(s.params || {}),
        `data-dash-search="${esc(s.search_id)}"`, count);
    }).join("") : dashEmpty("bookmark", "Save a provider search",
      "Set filters in Providers and save your search to run it again here.", "Browse providers", "providers");
  }
  const dashStages = {
    sourced: ["Sourced", "#2368eb"], contacted: ["Contacted", "#7155cf"],
    screening: ["Screening", "#08a0b1"], submitted: ["Submitted", "#e39a23"],
    hired: ["Hired", "#13905d"], rejected: ["Rejected", "#b7c4da"],
  };

  function dashGreet(firstName){
    const handle = S.user.email.split("@")[0].split(/[._+\-]/)[0];
    const fallback = /^[a-z]{2,20}$/i.test(handle) ? handle[0].toUpperCase() + handle.slice(1) : "";
    const name = firstName?.trim() || fallback;
    $("#dash-title").textContent = name ? `Welcome back, ${name}` : "Welcome back";
  }

  function dashPipeline(stages){
    const rows = Object.entries(dashStages).map(([key, [label, color]]) =>
      ({label, color, count:stages[key] || 0}));
    const total = rows.reduce((n, row) => n + row.count, 0);
    if (!total) return dashEmpty("layer-group", "Build your pipeline",
      "Add candidates to a talent pool to see how each shortlist is progressing.", "Open talent pools", "pools");
    let angle = 0;
    const slices = [], legend = [];
    for (const {label,color,count} of rows){
      const start = angle, size = count / total * 360;
      angle += size;
      const gap = count === total ? 0 : Math.min(1.5, size / 6);
      if (count) slices.push(`${color} ${start}deg ${angle - gap}deg, white ${angle - gap}deg ${angle}deg`);
      legend.push(`<li><span style="background:${color}"></span>${label}
        <b>${count.toLocaleString()}</b><small>${(size / 3.6).toLocaleString(undefined,{maximumFractionDigits:1})}%</small></li>`);
    }
    return `<div class="dash-breakdown">
      <div class="dash-ring" style="background:conic-gradient(${slices.join(",")})">
        <div><strong>${total.toLocaleString()}</strong><span>Pool entries</span></div>
      </div>
      <ul aria-label="Pool entries by stage">${legend.join("")}</ul>
    </div>`;
  }

  function dashPerson(row, activity){
    const name = row.name || "Candidate";
    const letters = name.split(/\s+/).slice(0,2).map(s => s[0]).join("").toUpperCase();
    const destination = activity ? `data-dash-pool="${esc(row.pool_id)}"` : `data-dash-thread="${esc(row.thread_id)}"`;
    const detail = activity ? row.pool_name : row.job_title || "Candidate message";
    const iso = activity ? row.updated_at : row.received_at;
    const stage = dashStages[row.stage];
    const badge = activity && stage ? `<span class="dash-stage" data-stage="${esc(row.stage)}">${stage[0]}</span>` : "";
    return `<button class="dash-person" ${destination}>
      <span class="dash-initials" aria-hidden="true">${esc(letters)}</span>
      <span class="dash-copy"><strong>${esc(name)}</strong><small>${esc(detail)}</small></span>
      ${badge}<time datetime="${esc(iso)}" title="${esc(new Date(iso).toLocaleString())}">${esc(shortTime(iso))}</time>
      ${activity ? "" : '<i class="fas fa-reply" aria-hidden="true"></i>'}
    </button>`;
  }

  function loadDashboard(){
    if (S.activePage !== "dashboard") return;
    const seq = ++dashboardRequest;
    const rec = isRecruiter();
    const current = () => seq === dashboardRequest && S.activePage === "dashboard";
    const today = new Date();
    $("#dash-date").textContent = today.toLocaleDateString(undefined, {weekday:"long", month:"long", day:"numeric", year:"numeric"});
    dashGreet(S.profile?.first_name);
    $("#dash-roles").textContent = rec ? "Open job orders" : "Jobs for you";
    $("#dash-org").hidden = true;
    $("#dash-all").hidden = false;
    $("#dash-all").dataset.page = rec ? "employer" : "jobs";
    $("#dash-all").setAttribute("aria-label", rec ? "View all job orders" : "View all jobs");
    $("#dash-saved-title").textContent = rec ? "Saved searches" : "Saved jobs";
    setDashSavedCount(0);
    $("#dashboard-jobs").innerHTML = loading("Loading jobs…");
    $("#dash-saved").innerHTML = loading(rec ? "Loading searches…" : "Loading saved jobs…");
    const metrics = rec ? [
      ["Open job orders","briefcase","employer"], ["Contacts revealed","unlock","credits"],
      ["Shortlisted candidates","user-check","pools"], ["Unread messages","comments","messages"],
    ] : [
      ["Open jobs","briefcase","jobs"], ["Applications","paper-plane","applications"],
      ["Saved jobs","bookmark","saved"], ["Profile complete","user-check","profile"],
    ];
    const values = [];
    $("#dash-metrics").hidden = false;
    $("#dash-metrics").innerHTML = metrics.map(([label, icon, page]) =>
      `<button class="dash-stat" data-page="${page}">
        <span class="dash-symbol"><i class="fas fa-${icon}" aria-hidden="true"></i></span>
        <span><b aria-label="Loading">…</b><small>${label}</small></span>
        <i class="fas fa-chevron-right" aria-hidden="true"></i></button>`).join("");
    if (rec){
      const tiles = $$("#dash-metrics button");
      tiles[1].title = "Distinct records you’ve revealed across MedHunt";
      tiles[2].title = "Unique candidates in your pools with at least one active stage";
    }
    const stat = (index, value, suffix = "") => {
      values[index] = value;
      // When a recruiter has no activity yet, lead with the setup actions.
      $("#dash-metrics").hidden = rec && metrics.every((_, i) => values[i] === 0);
      const el = $$("#dash-metrics b")[index];
      el.textContent = value == null ? "—" : value.toLocaleString() + suffix;
      if (value == null) el.setAttribute("aria-label", "Unavailable");
      else el.removeAttribute("aria-label");
    };
    const read = async (path, render, failed) => {
      try {
        const data = await get(path);
        if (current()) render(data);
      } catch(e) { if (current()) failed(); }
    };
    const jobs = $("#dashboard-jobs");
    const unavailable = () => {
      jobs.innerHTML = dashEmpty("circle-exclamation", "Couldn’t load jobs", "Please try again.", "Retry", "dashboard");
    };
    if (rec){
      if (S.searches) renderDashboardSearches();
      else loadSavedSearches().then(checkSavedSearches);
      const path = employerDashboardPath();
      read(path + (path.includes("?") ? "&" : "?") + "active_preview=true", d => {
        $("#dash-all").hidden = !d.employer;
        stat(0, d.employer ? d.kpis.open : 0);
        $("#dash-org").textContent = d.employer?.org_name || "";
        $("#dash-org").hidden = !d.employer;
        d.jobs.forEach(j => S.jobsById.set(j.job_id, j));
        jobs.innerHTML = d.jobs.length ? d.jobs.map(j => dashJob(j)).join("")
          : dashEmpty("briefcase", d.employer ? "No open job orders" : "Set up your organization",
            d.employer ? "Post a job order to start sourcing candidates." : "Create your organization before posting your first job order.",
            d.employer ? "Open job orders" : "Get started", "employer");
      }, () => { stat(0, null); unavailable(); });
      const pipeline = $("#dash-pipeline"), activity = $("#dash-activity"), replies = $("#dash-replies");
      pipeline.innerHTML = loading("Loading pipeline…");
      replies.innerHTML = loading("Checking conversations…");
      activity.innerHTML = loading("Loading updates…");
      const panels = $("#page-dashboard .dash-panels");
      panels.classList.remove("dash-no-pools", "dash-no-replies");
      refreshUnreadBadge().then(count => { if (current()) stat(3, count); });
      read("/api/analytics/recruiter-dashboard", d => {
        dashGreet(d.first_name);
        stat(1, d.contacts);
        stat(2, d.shortlisted);
        pipeline.innerHTML = dashPipeline(d.by_stage);
        activity.innerHTML = d.activity.map(r => dashPerson(r, true)).join("");
        panels.classList.toggle("dash-no-pools", !d.activity.length);
      }, () => {
        stat(1, null);
        stat(2, null);
        panels.classList.add("dash-no-pools");
        pipeline.innerHTML = dashEmpty("circle-exclamation", "Couldn’t load your pipeline",
          "Pool activity and contact totals are unavailable.", "Retry", "dashboard");
      });
      read("/api/messages/awaiting-reply", d => {
        panels.classList.toggle("dash-no-replies", !d.items.length);
        replies.innerHTML = d.items.length ? d.items.map(r => dashPerson(r, false)).join("")
          : dashEmpty("circle-check", "You’re caught up", "No candidate conversations are waiting for a reply.", "Open messages", "messages");
      }, () => {
        replies.innerHTML = dashEmpty("circle-exclamation", "Couldn’t load follow-ups",
          "Try again or check your inbox.", "Retry", "dashboard");
      });
      return;
    }
    stat(3, S.profile?.completion_score, "%");
    read("/api/jobs?limit=1", data => stat(0, data.total), () => stat(0, null));
    read("/api/jobs/recommended?limit=4", data => {
      $("#dash-roles").textContent = data.items.some(j => j.fit_score > 0) ? "Recommended jobs" : "Open jobs";
      jobs.innerHTML = data.items.length ? data.items.map(j => dashJob(j)).join("")
        : dashEmpty("briefcase", "No jobs available", "Set up a job alert to hear about new roles.", "Find jobs", "jobs");
    }, unavailable);
    read("/api/applications/mine", apps => stat(1, apps.length), () => stat(1, null));
    read("/api/applications/saved", list => {
      stat(2, list.length);
      setDashSavedCount(list.length);
      $("#dash-saved").innerHTML = list.length ? list.map(j => dashJob(j, true)).join("")
        : dashEmpty("bookmark", "Keep track of jobs", "Save a job from its details to revisit it here.", "Find jobs", "jobs");
    }, () => {
      stat(2, null);
      $("#dash-saved").innerHTML = dashEmpty("circle-exclamation", "Couldn’t load saved jobs", "Please try again.", "Retry", "dashboard");
    });
  }

  async function loadJobs(){
    const params = new URLSearchParams({limit:"50", group_openings:"true", count:"false"});
    if ($("#job-q").value.trim()) params.set("q", $("#job-q").value.trim());
    if ($("#job-type").value) params.set("job_type", $("#job-type").value);
    if ($("#job-state").value.trim()) params.set("state_code", $("#job-state").value.trim().toUpperCase());
    const list = $("#jobs-list");
    const request = S.jobsReq = (S.jobsReq || 0) + 1;
    list.setAttribute("aria-busy", "true");
    if (!list.querySelector("tr")) list.innerHTML = loadingRow(JOB_COLS, "Loading jobs...");
    try {
      const data = await get("/api/jobs?" + params.toString());
      if (request !== S.jobsReq) return;
      const seats = data.items.reduce((n,j) => n + (j.openings || 1), 0);
      const shown = data.items.length;
      $("#jobs-count").textContent = `${shown}${data.has_next ? "+" : ""} role${shown === 1 && !data.has_next ? "" : "s"}`
        + (seats > data.items.length ? ` · ${seats} openings on this page` : "");
      data.items.forEach(j => S.jobsById.set(j.job_id, j));   // for the sourcing header
      list.innerHTML = data.items.length ? data.items.map(jobRow).join("") : emptyRow(JOB_COLS, "No jobs match this search",
               "Try a broader title, or clear the state filter.", "fa-briefcase");
    } catch(e) {
      if (request === S.jobsReq) list.innerHTML = errorRow(JOB_COLS, "Could not load jobs");
    } finally {
      if (request === S.jobsReq) list.removeAttribute("aria-busy");
    }
  }

  // Built to scale to millions of rows: server-side filtering + paging. We never
  // fetch an exact COUNT for broad browses (that's an O(rows) scan) — the tab
  // totals come from the cached /facets endpoint, and Prev/Next uses the API's
  // has_next flag. Exact totals are omitted so large counts do not delay pages.
  const PAGE_SIZE = 60;
  // Broad professions and unambiguous role titles. Degree-only and ambiguous
  // abbreviations are not offered as directory profession filters.
  function providerParams(state=S.provider, opts={}){
    const params = new URLSearchParams({limit:String(PAGE_SIZE), count:"0"});
    ["q","specialty","state_code","zip"].forEach(k => {
      if (state[k] !== "" && state[k] != null) params.set(k, state[k]);
    });
    if (state.zip && state.radius_mi) params.set("radius_mi", state.radius_mi);
    params.set("offset", String(opts.offset || 0));
    return params;
  }
  function hasNonCategoryFilters(){
    const s = S.provider;
    return ["q","specialty","state_code","zip"].some(k => s[k]) || !!(s.radius_mi && s.zip);
  }
  function paintCounts(){
    $("#providers-count").textContent = providerCountLabel();
  }
  async function fetchProviders(params){
    const key = params.toString();
    const cached = S.providerCache.get(key);
    if (cached && cached.until > Date.now()) return cached.data;
    if (S.providerInflight.has(key)) return S.providerInflight.get(key);
    const req = getWithSignal("/api/provider-directory?" + key, S.providerAbort && S.providerAbort.signal)
      .then(d => {
        if (S.providerInflight.get(key) !== req) return d;
        S.providerCache.set(key,{data:d, until:Date.now()+15000});
        if (S.providerCache.size > 50) S.providerCache.delete(S.providerCache.keys().next().value);
        if (S.providerInflight.get(key) === req) S.providerInflight.delete(key);
        return d;
      })
      .catch(e => { if (S.providerInflight.get(key) === req) S.providerInflight.delete(key); throw e; });
    S.providerInflight.set(key, req);
    return req;
  }
  // Keep the directory size visible and show the current filtered estimate or
  // exact match count beside it when a search is active.
  function paintDirectorySize(){
    const exact = !hasNonCategoryFilters() && S.providerLastData?.total != null;
    const n = exact ? S.providerLastData.total : S.directoryEstimate;
    $("#pd-size").textContent = n == null ? "Provider directory" :
      `${exact ? "" : "About "}${Number(n).toLocaleString()} active provider${Number(n) === 1 ? "" : "s"}`;
  }
  function providerCountLabel(){
    if (!hasNonCategoryFilters()) return "All providers";
    if (!S.providerLastData) return "Search results";
    const n = S.providerTotal ?? S.providerEstimate;
    if (n == null) return "Matching providers";
    const prefix = S.providerTotal != null ? "" : S.providerEstimateIsLowerBound ? "At least " : "About ";
    return `${prefix}${Number(n).toLocaleString()} matching provider${Number(n) === 1 ? "" : "s"}`;
  }
  function renderProviderPage(data){
    const items = data.items || [];
    items.forEach(p => S.providerCards.set(p.npi, p));
    S.providerEstimate = data.estimated_total;
    S.providerEstimateIsLowerBound = !!data.estimate_is_lower_bound;
    paintDirectorySize();
    paintCounts();
    $("#providers-grid").innerHTML = items.length ? items.map(providerRow).join("") : emptyRow(PROVIDER_COLS, "No matching providers",
      "Try a different name, specialty or location, or increase the radius.", "fa-user-doctor");
    renderProviderBulkActions();
  }
  function renderPager(data){
    const shown = data.items?.length || 0;
    const start = S.providerOffset + 1, end = S.providerOffset + shown;
    $$("#page-providers .pd-pager").forEach(pager => {
      pager.innerHTML = !shown && !S.providerOffset ? "" : `
        <span>${shown ? `${start.toLocaleString()}–${end.toLocaleString()}` : "End of results"}</span>
        <button type="button" aria-label="Previous page" ${!S.providerOffset ? "disabled" : ""}><i class="fas fa-chevron-left"></i></button>
        <button type="button" aria-label="Next page" ${!S.providerHasNext ? "disabled" : ""}><i class="fas fa-chevron-right"></i></button>`;
      pager.querySelectorAll("button").forEach((button, i) => button.onclick = () => {
        S.providerOffset = Math.max(0, S.providerOffset + (i ? PAGE_SIZE : -PAGE_SIZE));
        loadProviders();
        $("#page-providers .pd-results").scrollIntoView({block:"start"});
      });
    });
  }

  function providerFilterChanged(){
    S.providerOffset = 0;
    S.providerTotal = null;
    S.providerEstimate = null;
    S.providerEstimateIsLowerBound = false;
    paintCounts();
    loadProviders();
  }
  // The external contact search (Quick Sourcer). Only offered where the server
  // says the integration is configured — on a deployment without a key the
  // button could only ever fail, so it is not drawn at all.
  function lookupBtn(id, label){
    if (!S.features.contact_lookup) return "";
    return `<button class="reveal-btn lookup-btn" data-lookup="${id}" data-lookup-label="${esc(label)}" title="Search public records for an email and phone. Each found contact uses one reveal credit.">`
      + `<i class="fas fa-magnifying-glass"></i>${esc(label)}</button>`;
  }
  function providerContactCell(p){
    const released = S.releasedContacts.get(p.profile_id);
    if (released) {
      const lines = [];
      if (released.email) lines.push(`<a href="mailto:${esc(released.email)}"><i class="fas fa-envelope"></i><span>${esc(released.email)}</span></a>`);
      if (released.phone) lines.push(`<a href="tel:${esc(released.phone)}"><i class="fas fa-phone"></i><span>${esc(released.phone)}</span></a>`);
      // Provenance is only worth showing once the contact is revealed.
      const by = p.contact_updated_by_email ? `<span class="contact-meta"><i class="fas fa-clock-rotate-left"></i>Updated by ${esc(p.contact_updated_by_email)}</span>` : "";
      // Already paid for, but we still hold no email (or no phone) for them —
      // the external search is the only way left to fill that gap.
      const gap = !released.email || !released.phone
        ? lookupBtn(p.profile_id, lines.length ? "Find more" : "Find contact") : "";
      return `<div class="contact-cell is-revealed">
        ${lines.length ? `<div class="contact-lines">${lines.join("")}</div>` : ""}
        ${gap}
        ${by}
      </div>`;
    }
    // Availability comes from has_email/has_phone — the values themselves are
    // not in the payload until the profile is released.
    if (!(p.has_email || p.has_phone)) {
      // Nothing to reveal, so nothing to pay for — but this is exactly the row
      // the external lookup exists for: a real person with no way to reach them.
      return `<div class="contact-cell">${lookupBtn(p.profile_id, "Find contact")}</div>`;
    }
    // Locked: one compact reveal action + a hint of which channels are on file.
    const avail = [
      p.has_email ? `<i class="fas fa-envelope" title="Email on file"></i>` : "",
      p.has_phone ? `<i class="fas fa-phone" title="Phone on file"></i>` : "",
    ].join("");
    return `<div class="contact-cell">
      <button class="reveal-btn" data-release="${p.profile_id}" title="Reveal contact details"><i class="fas fa-unlock-keyhole"></i>Reveal contact</button>
      <span class="contact-avail">${avail}</span>
    </div>`;
  }
  const NAME_CREDENTIALS = /(?:,\s*|\s+)(?:MD|M\.D\.|DO|D\.O\.|MBBS|MBCHB|DMD|DDS|DPM|DPT|PHARMD|PSYD|PHD|MPH|MSC|MS|MBA|MHA|RN|BSN|MSN|NP|FNP|DNP|PA-C|PA|FACP|FAAP|FACS|FACC|FAAD|LPN|LVN|CNA)\.?$/i;
  function formatProviderNamePart(value){
    let part = clean(value).replace(/[0-9]+/g, "");
    part = clean(part);
    if (!part) return "";
    while (NAME_CREDENTIALS.test(part)) part = part.replace(NAME_CREDENTIALS, "").trim();
    part = part.replace(/^[\s'’\"]+|[\s,;]+$/g, "");
    if (/^[A-Z\s.'’()-]+$/.test(part)) {
      part = part.toLowerCase().replace(/(^|[\s'’(-])([a-z])/g, (_m, lead, letter) => lead + letter.toUpperCase());
    }
    return part;
  }
  function providerRow(p){
    const city = [formatProviderNamePart(p.city), p.state_code].filter(Boolean).join(", ");
    const name = [p.first_name, p.middle_name, p.last_name].map(formatProviderNamePart).filter(Boolean).join(" ") || "Name unavailable";
    const id = esc(p.npi);
    const active = p.status === "ACTIVE";
    const letters = initials(formatProviderNamePart(p.first_name), formatProviderNamePart(p.last_name));
    return `<tr data-row="${id}">
      <td><input type="checkbox" class="row-check" data-pick="${id}" aria-label="Select ${esc(name)}" ${S.selected.has(p.npi) ? "checked" : ""}></td>
      <td><div class="cell-user"><span class="pd-initials" aria-hidden="true">${esc(letters)}</span>
        <div class="cell-id"><strong>${esc(name)}</strong>
          <button class="pd-npi" type="button" data-copy-npi="${id}" title="Copy NPI" aria-label="Copy NPI ${id}">NPI ${id} <i class="far fa-copy" aria-hidden="true"></i></button>
        </div></div></td>
      <td>${esc(p.credential || "—")}</td>
      <td>${esc(p.specialty || "Not listed")}${p.taxonomy_code ? `<small title="Taxonomy code">${esc(p.taxonomy_code)}</small>` : ""}</td>
      <td>${esc(city || "Not listed")}${p.zip_code ? `<small>${esc(p.zip_code)}</small>` : ""}</td>
      <td><span class="pd-status ${active ? "active" : ""}">${esc(active ? "Active" : p.status || "Unknown")}</span></td>
      <td>${directoryContactCell(p)}</td>
    </tr>`;
  }

  function directoryContactCell(p){
    const contact = S.directoryContacts.get(p.npi);
    if (contact && contact.status === "completed") return `<div class="contact-cell is-revealed">
      ${contact.email ? `<a href="mailto:${esc(contact.email)}"><i class="fas fa-envelope"></i><span>${esc(contact.email)}</span></a>` : ""}
      ${contact.phone ? `<a href="tel:${esc(contact.phone)}"><i class="fas fa-phone"></i><span>${esc(contact.phone)}</span></a>` : ""}
      <span class="contact-meta">${esc(contact.source || "Contact found")}</span></div>`;
    const pending = contact && ["queued","processing"].includes(contact.status);
    const label = pending ? "Searching…" : contact && ["failed","not_found"].includes(contact.status) ? "Try again" : "Find contact";
    const icon = pending ? "fa-spinner fa-spin" : "fa-magnifying-glass";
    return `<div class="contact-cell"><button class="reveal-btn lookup-btn" data-directory-lookup="${esc(p.npi)}" ${!S.features.contact_lookup || pending ? "disabled" : ""} title="Search for an email or phone; successful matches use a reveal credit."><i class="fas ${icon}"></i>${label}</button>
      ${contact && contact.detail ? `<span class="contact-meta">${esc(contact.detail)}</span>` : ""}</div>`;
  }
  async function loadProviders(){
    if (!isRecruiter()) return;
    // Return the visible page without waiting for a count across the full
    // matching set. Pagination uses has_next until an exact count is needed.
    const wantCount = false;
    const params = providerParams(S.provider, {offset:S.providerOffset, count:wantCount});
    const requestKey = params.toString();
    if (S.providerPendingKey !== requestKey) {
      if (S.providerAbort) {
        S.providerAbort.abort();
        S.providerInflight.delete(S.providerPendingKey);
      }
      S.providerAbort = new AbortController();
      S.providerPendingKey = requestKey;
    }
    const seq = ++S.providerReq;
    const needsNetwork = !(S.providerCache.get(requestKey)?.until > Date.now());
    paintProviderChips();
    const grid = $("#providers-grid"), status = $("#provider-loading-status");
    S.providerLastData = null;
    if (needsNetwork) {
      status.classList.remove("hidden");
      grid.setAttribute("aria-busy", "true");
      grid.innerHTML = loadingRow(PROVIDER_COLS, "Loading providers…");
      paintCounts();
      $$("#page-providers .pd-pager").forEach(pager => pager.replaceChildren());
      renderProviderBulkActions();
    }
    try {
      const data = await fetchProviders(params);
      if (seq !== S.providerReq) return;
      S.providerTotal = data.total ?? null;
      S.providerHasNext = !!data.has_next;
      S.providerLastData = data;
      renderProviderPage(data);
      renderPager(data);
    } catch(e) {
      if (seq !== S.providerReq) return;
      const message = e.status === 403 ? "Recruiter access required" : "Couldn’t load providers";
      grid.innerHTML = stateRow(PROVIDER_COLS, errorState(message, "Check your connection and try again.") +
        '<button type="button" class="pd-retry">Retry search</button>');
      $(".pd-retry").onclick = loadProviders;
    } finally {
      if (seq === S.providerReq) {
        grid.removeAttribute("aria-busy");
        status.classList.add("hidden");
        // The results request takes priority over retrieving filter choices.
        if (!S.facetsLoaded) loadProviderFacets();
      }
    }
  }
  function setProviderOption(selector, value){
    const select = $(selector);
    if (value && ![...select.options].some(option => option.value === value)) {
      select.add(new Option(value, value));
    }
    select.value = value || "";
  }
  async function loadProviderFacets(){
    if (!isRecruiter() || S.facetsLoaded || S.facetsLoading) return;
    S.facetsLoading = true;
    $("#pd-facet-error").hidden = true;
    try {
      const f = await get("/api/provider-directory/facets");
      // The user may be editing the query or ZIP while the options load.
      for (const [selector, options] of [["#provider-specialty", f.specialties], ["#provider-state", f.states]]) {
        const select = $(selector), value = select.value;
        select.length = 1;
        for (const option of options || []) select.add(new Option(option, option));
        setProviderOption(selector, value);
      }
      S.facetsLoaded = true;
      S.directoryEstimate = f.estimated_total;
      paintDirectorySize();
    } catch(e) { $("#pd-facet-error").hidden = false; }
    finally { S.facetsLoading = false; }
  }
  function paintProviderChips(){
    const {q, specialty, state_code, zip, radius_mi} = S.provider;
    const entries = Object.entries({q, specialty, state_code, zip:zip && `Within ${radius_mi || 25} mi of ${zip}`}).filter(([,v]) => v);
    $("#pd-active").hidden = !entries.length;
    $("#pd-chips").innerHTML = entries.map(([k,v]) =>
      `<button type="button" data-remove-filter="${k}" aria-label="Remove ${esc(v)}">${esc(v)} <i class="fas fa-xmark"></i></button>`).join("");
  }
  function wireProviderSearch(){
    const q = $("#provider-q"), zip = $("#provider-zip"), radius = $("#provider-radius");
    const toggle = $("#pd-toggle"), saved = $("#pd-saved");
    const expand = open => toggle.setAttribute("aria-expanded", String(open));
    const paintRadius = () => {
      radius.disabled = zip.value.length !== 5;
      $("#pd-distance").hidden = radius.disabled;
      $("#pd-zip-label").textContent = zip.value;
      $("#radius-value").textContent = radius.value;
      const pct = (radius.value - radius.min) * 100 / (radius.max - radius.min);
      radius.style.background = `linear-gradient(90deg,var(--accent) ${pct}%,var(--line) ${pct}%)`;
      $("#pd-zip-error").hidden = true;
      zip.removeAttribute("aria-invalid");
    };
    let timer;
    function submit(force = false){
      clearTimeout(timer);
      if (zip.value && zip.value.length !== 5) {
        expand(true);
        $("#pd-zip-error").hidden = false;
        zip.setAttribute("aria-invalid", "true");
        if (force) zip.focus();
        return false;
      }
      const next = {q:q.value.trim(), specialty:$("#provider-specialty").value,
        state_code:$("#provider-state").value, zip:zip.value, radius_mi:radius.value};
      if (force || Object.keys(next).some(k => next[k] !== S.provider[k])) {
        S.provider = next;
        providerFilterChanged();
      }
      return true;
    }
    q.oninput = () => { clearTimeout(timer); timer = setTimeout(submit, 220); };
    zip.oninput = () => {
      clearTimeout(timer);
      zip.value = zip.value.replace(/\D/g,"").slice(0,5);
      paintRadius();
      if (!zip.value || zip.value.length === 5) timer = setTimeout(submit, 350);
    };
    radius.oninput = paintRadius;
    radius.onchange = $("#provider-specialty").onchange = $("#provider-state").onchange = () => submit();
    $("#pd-form").onsubmit = e => { e.preventDefault(); submit(true); };
    toggle.onclick = () => expand(toggle.getAttribute("aria-expanded") !== "true");
    $("#pd-facet-retry").onclick = loadProviderFacets;
    $("#pd-home").onclick = () => showPage("dashboard");
    $("#search-reset").onclick = () => {
      clearTimeout(timer);
      S.provider = {q:"", specialty:"", zip:"", radius_mi:"25", state_code:""};
      syncProviderControls();
      providerFilterChanged();
      q.focus();
    };
    $("#pd-chips").onclick = e => {
      const key = e.target.closest("[data-remove-filter]")?.dataset.removeFilter;
      if (!key) return;
      const field = {q, specialty:$("#provider-specialty"), state_code:$("#provider-state"), zip}[key];
      field.value = "";
      if (key === "zip") { radius.value = "25"; paintRadius(); }
      submit();
    };
    $("#provider-save-search").onclick = () => { if (submit()) saveCurrentSearch(); };
    saved.ontoggle = () => { if (saved.open && !S.searches) loadSavedSearches(); };
    document.addEventListener("click", e => { if (!saved.contains(e.target)) saved.open = false; });
    saved.onkeydown = e => { if (e.key === "Escape") { saved.open = false; saved.querySelector("summary").focus(); } };
    $("#providers-grid").onclick = async e => {
      const npi = e.target.closest("[data-copy-npi]")?.dataset.copyNpi;
      if (!npi) return;
      try { await navigator.clipboard.writeText(npi); toast("NPI copied."); }
      catch { toast(`NPI ${npi}`, {title:"Copy unavailable"}); }
    };
  }


  function fieldRow(label, value, hint){
    return `<div><div class="muted">${esc(label)}</div><strong>${
      value ? esc(value) : `<span class="cell-none">${esc(hint || "Not provided")}</span>`}</strong></div>`;
  }
  async function loadProfile(){
    // A recruiter has no candidate profile — this page is their account, not a
    // "complete your profile to appear in search" flow (which would be wrong,
    // since recruiters aren't listed in the directory).
    if (isRecruiter()){ renderAccountView(); return; }
    if (!S.profile) {
      $("#profile-card").innerHTML = emptyState("No profile yet", "Add your details to appear in search.", "fa-id-card");
      loadPrivacy();   // the account-deletion danger zone still applies
      return;
    }
    const p = S.profile;
    $("#profile-sub").textContent = `${p.completion_score || 0}% complete`;
    $("#profile-card").innerHTML = `<div class="profile-grid">
      ${fieldRow("Name", `${p.first_name || ""} ${p.last_name || ""}`.trim())}
      ${fieldRow("Licence / title", p.profession_type, "Add your licence")}
      ${fieldRow("Specialty", p.specialty, "Add your specialty")}
      ${fieldRow("Experience", p.years_experience ? `${p.years_experience} years` : "", "Add your experience")}
      ${fieldRow("Email", p.email || (S.user && S.user.email))}
      ${fieldRow("Phone", p.phone)}
      ${fieldRow("Location", [p.city, p.state_code].filter(Boolean).join(", "))}
      ${fieldRow("Desired rate", p.pay_min_hourly ? `$${p.pay_min_hourly}/hr` : "")}
      ${fieldRow("Open to work", p.open_to_work ? "Yes" : "Not set")}
      ${fieldRow("Resume", p.resume_url ? "On file" : "", "Upload one")}
    </div>`;
    loadCompletion();
    loadCredentials();
    renderSecurity();
    loadPrivacy();
  }
  // Recruiters see an Account page here, not a candidate profile: their sign-in
  // details plus the account-deletion controls (rendered by loadPrivacy).
  function renderAccountView(){
    const u = S.user || {};
    const head = $("#page-profile .section-head h1");
    if (head) head.textContent = "Account";
    const sub = $("#profile-sub");
    if (sub) sub.textContent = "Your sign-in and account settings";
    const edit = $("#profile-edit");
    if (edit) edit.classList.add("hidden");     // nothing candidate-shaped to edit
    const progress = $("#profile-progress");
    if (progress) progress.innerHTML = "";
    const creds = $("#profile-credentials");
    if (creds) creds.innerHTML = "";
    const since = u.created_at
      ? new Date(u.created_at).toLocaleDateString([], {year:"numeric", month:"short", day:"numeric"})
      : "";
    $("#profile-card").innerHTML = `<div class="profile-grid">
      ${fieldRow("Email", u.email)}
      ${fieldRow("Account type", "Recruiter")}
      ${fieldRow("Email verified", u.email_verified_at ? "Yes" : "Not verified")}
      ${fieldRow("Member since", since)}
    </div>`;
    renderSecurity();  // 2FA + change password
    loadPrivacy();     // account-deletion danger zone
  }

  // --- Security (2FA + password), for both roles ---------------------------
  async function refreshUser(){
    try { S.user = await get("/api/auth/me"); } catch(e) { /* keep the old copy */ }
  }
  function renderSecurity(){
    const box = $("#profile-security");
    if (!box) return;
    const on = !!(S.user && S.user.mfa_enabled);
    box.innerHTML = `<div class="privacy-wrap">
      <h3>Security</h3>
      <div class="sec-row">
        <div><strong>Two-factor authentication</strong>
          <div class="muted">${on
            ? "On — a code from your authenticator app is required when you sign in."
            : "Add a second step at sign-in using an authenticator app."}</div></div>
        <span class="spacer"></span>
        <span class="privacy-state ${on ? "on" : "off"}">${on ? "On" : "Off"}</span>
        <button class="btn ${on ? "danger" : "primary"} small" id="mfa-toggle">${on ? "Turn off" : "Enable"}</button>
      </div>
      <div class="sec-row">
        <div><strong>Password</strong>
          <div class="muted">Change the password you sign in with.</div></div>
        <span class="spacer"></span>
        <button class="btn small" id="pw-change">Change password</button>
      </div>
    </div>`;
    const mt = $("#mfa-toggle");
    if (mt) mt.onclick = on ? disableMfa : enableMfa;
    const pc = $("#pw-change");
    if (pc) pc.onclick = changePassword;
  }
  async function enableMfa(){
    let enroll;
    try { enroll = await post("/api/auth/mfa/enroll", {}); }
    catch(e) { return toast(e.message || "Could not start setup.", {kind:"err"}); }
    // No QR (the CSP blocks external libraries) — authenticator apps all accept
    // a setup key typed in by hand, so we show that.
    const v = await formDialog({
      title: "Turn on two-factor authentication",
      intro: "Add this setup key to an authenticator app (Google Authenticator, Authy, "
           + "1Password…), then enter the 6-digit code it shows. Setup key: " + enroll.secret,
      submit: "Verify & turn on",
      fields: [{name:"code", label:"6-digit code", required:true, wide:true,
                placeholder:"123456", max:6}],
    });
    if (!v) return;
    try {
      await post("/api/auth/mfa/verify", {code: (v.code || "").trim()});
      await refreshUser();
      toast("Two-factor authentication is on.", {title:"2FA enabled"});
      renderSecurity();
    } catch(e) {
      toast(e.status === 400 ? "That code didn't match — use the current one from your app."
          : (e.message || "That did not work."), {title:"Could not enable 2FA", kind:"err"});
    }
  }
  async function disableMfa(){
    const v = await formDialog({
      title: "Turn off two-factor authentication",
      intro: "Enter a current code from your authenticator app to confirm.",
      submit: "Turn off 2FA",
      fields: [{name:"code", label:"6-digit code", required:true, wide:true,
                placeholder:"123456", max:6}],
    });
    if (!v) return;
    try {
      await post("/api/auth/mfa/disable", {code: (v.code || "").trim()});
      await refreshUser();
      toast("Two-factor authentication is off.", {title:"2FA disabled"});
      renderSecurity();
    } catch(e) {
      toast(e.status === 400 ? "That code didn't match." : (e.message || "That did not work."),
            {title:"Could not disable 2FA", kind:"err"});
    }
  }
  async function changePassword(){
    const v = await formDialog({
      title: "Change your password",
      submit: "Change password",
      fields: [
        {name:"current_password", label:"Current password", type:"password", required:true, wide:true},
        {name:"new_password", label:"New password", type:"password", required:true, wide:true,
         placeholder:"At least 8 characters"},
        {name:"confirm", label:"Confirm new password", type:"password", required:true, wide:true},
      ],
    });
    if (!v) return;
    if ((v.new_password || "").length < 8)
      return toast("New password must be at least 8 characters.", {kind:"err"});
    if (v.new_password !== v.confirm)
      return toast("The new passwords don't match.", {kind:"err"});
    try {
      await post("/api/auth/change-password",
                 {current_password: v.current_password, new_password: v.new_password});
      toast("Your password has been changed.", {title:"Password updated"});
    } catch(e) {
      toast(e.status === 400 ? "Your current password is incorrect."
          : (e.message || "That did not work."), {title:"Could not change password", kind:"err"});
    }
  }
  // Tells a professional exactly what is still missing. An incomplete profile
  // is not a cosmetic problem here: the matching engine ranks on licence,
  // specialty, experience and location, so a blank profile is unfindable.
  async function loadCompletion(){
    const box = $("#profile-progress");
    if (!box) return;
    try {
      const c = await get("/api/profiles/me/completion");
      const pct = Math.max(0, Math.min(100, c.score || 0));
      box.innerHTML = `<div class="pc-wrap">
        <div class="pc-head"><b>${pct}%</b><span>${c.complete
          ? "Your profile is complete — recruiters can find you."
          : "Complete your profile so recruiters can find you"}</span></div>
        <div class="pc-bar"><i class="${c.complete ? "done" : ""}" style="width:${pct}%"></i></div>
        ${c.missing.length ? `<div class="pc-missing">${
          c.missing.map(m => `<span class="pc-chip">${esc(m)}</span>`).join("")}</div>` : ""}
        ${c.missing.length ? `<p class="pc-note">Recruiters search by licence, specialty, experience and location —
          without them your profile will not appear in their results.</p>` : ""}
      </div>`;
    } catch(e) {
      box.innerHTML = `<div class="inline-feedback" role="alert"><i class="fas fa-triangle-exclamation" aria-hidden="true"></i>
        Profile completion could not load. <button type="button">Retry</button></div>`;
      box.querySelector("button").onclick = loadCompletion;
    }
  }
  // --- Credentials (the professional's own licences) -----------------------
  async function loadCredentials(){
    const box = $("#profile-credentials");
    if (!box || isRecruiter()) { if (box) box.innerHTML = ""; return; }
    try {
      const c = await get("/api/profiles/me/credentials");
      const row = (label, sub, status, days, id) => `<div class="cred-row">
        <b>${esc(label)}</b><span class="muted">${esc(sub || "")}</span>
        <span class="spacer"></span>
        <span class="cred-pill ${status}">${status === "expiring" ? `${days}d left`
          : status === "expired" ? "expired" : status === "valid" ? "valid" : "no expiry"}</span>
        ${id ? `<button class="cred-del" data-cred-del="${id}" title="Remove"><i class="fas fa-xmark"></i></button>` : ""}
      </div>`;
      box.innerHTML = `<div class="cred-wrap">
        <div class="cred-head"><h3>Licences &amp; certifications</h3>
          <button class="btn small primary" id="cred-add"><i class="fas fa-plus"></i>Add licence</button></div>
        ${c.alerts.length ? `<div class="cred-alert"><i class="fas fa-triangle-exclamation"></i>
           ${c.alerts.map(a => `${esc(a.label)} ${a.status === "expired" ? "has expired"
             : `expires in ${a.days_left} days`}`).join(" · ")}</div>` : ""}
        ${c.licenses.map(l => row(`${l.license_type} — ${l.state_code}`,
            [l.license_number, l.is_compact ? "compact" : ""].filter(Boolean).join(" · "),
            l.status, l.days_left, l.license_id)).join("")}
        ${c.certifications.map(x => row(x.cert_name, "", x.status, x.days_left, null)).join("")}
        ${(!c.licenses.length && !c.certifications.length)
          ? `<p class="muted" style="font-size:12.5px">No licences on file. Recruiters filter by
             licence and state — adding yours makes you findable.</p>` : ""}
        ${c.compact_eligible ? `<p class="pc-note"><i class="fas fa-shield-halved"></i>
           You hold a compact licence — eligible to practise in around 40 states.</p>` : ""}
      </div>`;
      const add = $("#cred-add");
      if (add) add.onclick = addCredential;
      $$("#profile-credentials [data-cred-del]").forEach(b => b.onclick = async () => {
        try { await del(`/api/profiles/me/licenses/${b.dataset.credDel}`); loadCredentials(); }
        catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
      });
    } catch(e) {
      box.innerHTML = `<div class="inline-feedback" role="alert"><i class="fas fa-triangle-exclamation" aria-hidden="true"></i>
        Credentials could not load. <button type="button">Retry</button></div>`;
      box.querySelector("button").onclick = loadCredentials;
    }
  }
  async function addCredential(){
    const v = await formDialog({
      title: "Add a licence",
      intro: "Recruiters filter by licence and state. An expiry date lets us warn "
           + "you before it lapses.",
      submit: "Add licence",
      fields: [
        {name:"license_type", label:"Licence type", required:true, placeholder:"RN, LPN, MD, PT…"},
        {name:"state_code", label:"Issuing state", required:true, placeholder:"TX", max:2},
        {name:"license_number", label:"Licence number", hint:"optional"},
        {name:"expiry_date", label:"Expires", type:"date", hint:"optional", wide:true},
      ],
    });
    if (!v) return;
    try {
      await post("/api/profiles/me/licenses", {
        license_type: v.license_type.toUpperCase(),
        state_code: v.state_code.toUpperCase(),
        license_number: v.license_number || "",
        expiry_date: v.expiry_date || null});
      toast("Added to your profile.", {title:"Licence saved"});
      loadCredentials(); loadWallet();
    } catch(e) { toast(e.message, {title:"Could not add licence", kind:"err"}); }
  }

  // --- Credential Wallet (seeker) ------------------------------------------
  function walletStat(n, label, cls){
    return `<div class="wallet-stat ${cls || ""}"><b>${n}</b><span>${esc(label)}</span></div>`;
  }
  function expiryPill(status, days){
    const label = status === "expired" ? "Expired"
      : status === "expiring" ? `${days}d left`
      : status === "valid" ? "Valid" : "No expiry";
    return `<span class="cred-pill ${status}">${esc(label)}</span>`;
  }
  function licCard(l){
    const verif = l.verified
      ? `<span class="wallet-badge ok"><i class="fas fa-circle-check"></i>${esc((l.verification_status || "").replace(/_/g, " "))}</span>`
      : `<span class="wallet-badge">Unverified</span>`;
    return `<div class="wallet-card">
      <div class="wallet-main">
        <div class="wallet-title"><b>${esc(l.license_type)}</b><span class="wallet-state">${esc(l.state_code)}</span>
          ${l.is_compact ? `<span class="wallet-badge compact"><i class="fas fa-shield-halved"></i>Compact</span>` : ""}</div>
        <div class="wallet-sub">${esc(l.license_number || "No number on file")}${l.expiry_date ? ` · expires ${esc(String(l.expiry_date).slice(0,10))}` : ""}</div>
        <div class="wallet-badges">${verif}</div>
      </div>
      <div class="wallet-right">${expiryPill(l.status, l.days_left)}
        <button class="cred-del" data-lic-del="${esc(l.license_id)}" title="Remove"><i class="fas fa-xmark"></i></button></div>
    </div>`;
  }
  function certCard(x){
    return `<div class="wallet-card">
      <div class="wallet-main">
        <div class="wallet-title"><b>${esc(x.cert_name)}</b></div>
        <div class="wallet-sub">${x.expiry_date ? `expires ${esc(String(x.expiry_date).slice(0,10))}` : "No expiry on file"}</div>
      </div>
      <div class="wallet-right">${expiryPill(x.status, x.days_left)}
        <button class="cred-del" data-cert-del="${esc(x.cert_id)}" title="Remove"><i class="fas fa-xmark"></i></button></div>
    </div>`;
  }
  async function loadWallet(){
    const box = $("#wallet-body");
    if (!box) return;
    box.innerHTML = loading("Loading your credentials...");
    try {
      const c = await get("/api/profiles/me/credentials");
      S.wallet = c;
      const all = [...(c.licenses || []), ...(c.certifications || [])];
      const by = s => all.filter(x => x.status === s).length;
      box.innerHTML =
        `<div class="wallet-summary">
          ${walletStat(all.length, "Credentials")}
          ${walletStat(by("valid"), "Valid", "valid")}
          ${walletStat(by("expiring"), "Expiring soon", by("expiring") ? "expiring" : "")}
          ${walletStat(by("expired"), "Expired", by("expired") ? "expired" : "")}
        </div>`
        + ((c.alerts && c.alerts.length) ? `<div class="cred-alert"><i class="fas fa-triangle-exclamation"></i>
            ${c.alerts.map(a => `${esc(a.label)} ${a.status === "expired" ? "has expired" : `expires in ${a.days_left} days`}`).join(" · ")}</div>` : "")
        + (c.compact_eligible ? `<p class="pc-note"><i class="fas fa-shield-halved"></i>You hold a compact licence — eligible to practise in around 40 states.</p>` : "")
        + `<div class="wallet-section"><h2>Licences</h2>${
            (c.licenses || []).length ? `<div class="wallet-list">${c.licenses.map(licCard).join("")}</div>`
              : emptyState("No licences yet", "Add your licences so recruiters can find you and we can track expiry.", "fa-id-card")}</div>`
        + `<div class="wallet-section"><h2>Certifications</h2>${
            (c.certifications || []).length ? `<div class="wallet-list">${c.certifications.map(certCard).join("")}</div>`
              : emptyState("No certifications yet", "Add BLS, ACLS, CCRN and the rest to complete your profile.", "fa-certificate")}</div>`;
      $$("#wallet-body [data-lic-del]").forEach(b => b.onclick = async () => {
        try { await del(`/api/profiles/me/licenses/${b.dataset.licDel}`); loadWallet(); loadCredentials(); }
        catch(e) { toast(e.message || "That did not work.", {kind:"err"}); }
      });
      $$("#wallet-body [data-cert-del]").forEach(b => b.onclick = async () => {
        try { await del(`/api/profiles/me/certifications/${b.dataset.certDel}`); loadWallet(); }
        catch(e) { toast(e.message || "That did not work.", {kind:"err"}); }
      });
    } catch(e) { box.innerHTML = errorState("Could not load your credentials"); }
  }
  async function addCertification(){
    const v = await formDialog({
      title: "Add a certification",
      intro: "BLS, ACLS, PALS, CCRN, TNCC… An expiry date lets us warn you before it lapses.",
      submit: "Add certification",
      fields: [
        {name:"cert_name", label:"Certification", required:true, placeholder:"BLS, ACLS, CCRN…"},
        {name:"issuing_body", label:"Issuing body", hint:"optional", placeholder:"AHA, AACN…"},
        {name:"cert_number", label:"Number", hint:"optional"},
        {name:"expiry_date", label:"Expires", type:"date", hint:"optional", wide:true},
      ],
    });
    if (!v) return;
    try {
      await post("/api/profiles/me/certifications", {
        cert_name: v.cert_name, issuing_body: v.issuing_body || null,
        cert_number: v.cert_number || null, expiry_date: v.expiry_date || null});
      toast("Added to your credentials.", {title:"Certification saved"});
      loadWallet();
    } catch(e) { toast(e.message, {title:"Could not add certification", kind:"err"}); }
  }
  function copyCredentialSummary(){
    const c = S.wallet;
    if (!c || (!(c.licenses || []).length && !(c.certifications || []).length))
      return toast("Add a licence or certification first.", {kind:"err"});
    const name = S.profile ? `${S.profile.first_name} ${S.profile.last_name}`.trim() : "";
    const lines = [];
    if (name) lines.push(name);
    lines.push("Credentials (via MedHunt)", "");
    if ((c.licenses || []).length){
      lines.push("Licences:");
      c.licenses.forEach(l => lines.push(`  - ${l.license_type} (${l.state_code})`
        + (l.is_compact ? " [compact]" : "") + (l.license_number ? " #" + l.license_number : "")
        + (l.expiry_date ? " - exp " + String(l.expiry_date).slice(0, 10) : "")));
    }
    if ((c.certifications || []).length){
      lines.push("Certifications:");
      c.certifications.forEach(x => lines.push(`  - ${x.cert_name}`
        + (x.expiry_date ? " - exp " + String(x.expiry_date).slice(0, 10) : "")));
    }
    const text = lines.join("\n");
    if (navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(
        () => toast("Paste it into an email or message to a recruiter.", {title:"Credential summary copied"}),
        () => toast("Could not copy automatically — select and copy manually.", {kind:"err"}));
    } else {
      toast("Copying isn't supported in this browser.", {kind:"err"});
    }
  }

  function openProfileForm(){
    const p = S.profile || {}, f = $("#profile-form");
    f.classList.remove("hidden");
    $("#profile-card").classList.add("hidden");
    $("#profile-edit").classList.add("hidden");
    ["first_name","last_name","profession_type","specialty","years_experience","phone",
     "city","state_code","pay_min_hourly","headline","bio"].forEach(k => {
      const el = f.elements[k];
      if (el) el.value = p[k] == null ? "" : p[k];
    });
    if (f.elements.available_date)
      f.elements.available_date.value = p.available_date ? String(p.available_date).slice(0,10) : "";
    if (f.elements.open_to_work) f.elements.open_to_work.checked = !!p.open_to_work;
    $("#profile-msg").textContent = "";
  }
  function closeProfileForm(){
    $("#profile-form").classList.add("hidden");
    $("#profile-card").classList.remove("hidden");
    $("#profile-edit").classList.remove("hidden");
  }
  async function saveProfile(e){
    e.preventDefault();
    const f = $("#profile-form"), msg = $("#profile-msg");
    const body = {};
    ["first_name","last_name","profession_type","specialty","phone","city",
     "headline","bio"].forEach(k => { const v = (f.elements[k].value || "").trim(); if (v) body[k] = v; });
    const st = (f.elements.state_code.value || "").trim().toUpperCase();
    if (st) body.state_code = st;
    ["years_experience","pay_min_hourly"].forEach(k => {
      const v = f.elements[k].value;
      if (v !== "" && !isNaN(Number(v))) body[k] = Number(v);
    });
    if (f.elements.available_date.value) body.available_date = f.elements.available_date.value;
    body.open_to_work = !!f.elements.open_to_work.checked;
    msg.className = "pf-msg"; msg.textContent = "Saving…";
    try {
      S.profile = await patch("/api/profiles/me", body);
      msg.className = "pf-msg ok"; msg.textContent = "Saved.";
      loadProfile();
      setTimeout(closeProfileForm, 700);
    } catch(err) {
      msg.className = "pf-msg err"; msg.textContent = err.message || "Could not save.";
    }
  }

  async function loadFeed(){
    $("#feed-list").innerHTML = loading("Loading feed...");
    try {
      const data = await get("/api/social/posts?limit=20");
      $("#feed-list").innerHTML = (data.items || data || []).map(p => `<div class="list-row"><div><strong>${esc(p.author_name || "MedHunt")}</strong><div class="muted">${esc(p.body || "")}</div></div></div>`).join("") || emptyState("Nothing posted yet", "This is where updates from the "
                 + "community will appear.", "fa-comments");
    } catch(e) { $("#feed-list").innerHTML = errorState("Could not load the feed"); }
  }
  async function loadNotifications(quiet=false){
    const box = $("#notifications-list");
    if (!quiet || !box.children.length) box.innerHTML = loading("Loading notifications...");
    try {
      const data = await get("/api/notifications");
      if (!data || !data.length){
        box.innerHTML = emptyState("You are all caught up",
          "Replies, matches and licence reminders land here.", "fa-bell");
        return;
      }
      const unread = data.filter(n => !n.is_read).length;
      box.innerHTML =
        (unread ? `<div class="notif-head"><span class="muted">${unread} unread</span>
           <button class="btn ghost small" id="notif-read-all">Mark all as read</button></div>` : "")
        + data.map(n => `<div class="list-row notif-row ${n.is_read ? "" : "unread"}" data-notif="${esc(n.notification_id)}">
            <div><strong>${esc(n.title)}</strong><div class="muted">${esc(n.body || "")}</div>
              <div class="notif-time">${esc(shortTime(n.created_at))}</div></div>
            ${n.is_read ? "" : `<span class="notif-dot" title="Unread"></span>`}
          </div>`).join("");
      const all = $("#notif-read-all");
      if (all) all.onclick = async () => {
        try { await post("/api/notifications/read-all", {}); }
        catch(e) { return toast(e.message || "That did not work.", {kind:"err"}); }
        loadNotifications();
        refreshNotificationBadge();
      };
      $$("#notifications-list [data-notif]").forEach(row => row.onclick = async () => {
        try {
          if (row.classList.contains("unread")) {
            await post(`/api/notifications/${row.dataset.notif}/read`, {});
            row.classList.remove("unread");
            const dot = row.querySelector(".notif-dot"); if (dot) dot.remove();
            refreshNotificationBadge();
          }
        } catch(e) { /* leave the row as-is on failure */ }
        if (data?.find(n => n.notification_id === row.dataset.notif)?.data?.source === "medhunt") showPage("medhuntreplies");
      });
    } catch(e) { box.innerHTML = errorState("Could not load notifications"); }
  }
  async function loadEmployer(){
    $("#employer-panel").innerHTML = loading("Loading recruiter dashboard...");
    try {
      const d = await get(employerDashboardPath());
      $("#employer-sub").textContent = d.employer ? d.employer.org_name : "Create an organization first";
      S.employer = d.employer || null;
      $("#employer-panel").innerHTML = d.employer
        ? `<div class="emp-summary">
             <div class="emp-head">
               <div class="emp-org">
                 <span class="emp-org-label">Organization</span>
                 <h2 class="emp-org-name">${esc(d.employer.org_name)}</h2>
                 ${d.employer.is_verified ? `<span class="emp-verified"><i class="fas fa-circle-check"></i>Verified</span>` : ""}
               </div>
               <button class="btn ghost small" id="org-manage"><i class="fas fa-building-user"></i>Manage organization</button>
             </div>
             <div class="emp-kpis">
               ${[["Open orders", d.kpis.jobs], ["Applications", d.kpis.applications],
                  ["Interviews", d.kpis.interviews], ["Offers", d.kpis.offers],
                  ["Hired", d.kpis.hired]].map(([l, n]) =>
                 `<div class="emp-kpi"><b>${esc(n ?? 0)}</b><span>${esc(l)}</span></div>`).join("")}
             </div>
           </div>`
        : `<div class="match-empty"><i class="fas fa-building"></i><h3>No organization yet</h3>
           <p>Create one to post job orders and source candidates against them.</p>
           <button class="btn primary" id="org-create"><i class="fas fa-plus"></i>Create organization</button></div>`;
      const oc = $("#org-create");
      if (oc) oc.onclick = createOrg;
      const om = $("#org-manage");
      if (om) om.onclick = () => showPage("orgadmin");
      renderEmployerJobs(d.jobs || []);
    } catch(e) { $("#employer-panel").innerHTML = errorState("Could not load the employer dashboard"); }
  }

  const ORG_ROLE_LABEL = {owner:"Owner", admin:"Admin", manager:"Manager", recruiter:"Member"};
  async function setMemberRole(userId, role){
    try {
      await patch(`/api/employers/${S.employer.employer_id}/members/${userId}`, {member_role: role});
      toast("Role updated.", {title:"Team"});
      afterTeamChange();
    } catch(e) { toast(e.message || "Could not change the role.", {title:"Role", kind:"err"}); afterTeamChange(); }
  }
  async function setMemberQuickSourcerLimit(userId){
    const input = $$("#orgadmin-panel [data-member-qs-limit-input]")
      .find(node => node.dataset.memberQsLimitInput === userId);
    if (!input) return;
    const raw = input.value.trim();
    const limitOverride = raw === "" ? null : Number(raw);
    if (limitOverride !== null && (!Number.isInteger(limitOverride) || limitOverride < 1 || limitOverride > 80)){
      toast("Enter a member limit from 1 to 80, or leave it blank to inherit the organization default.", {title:"Quick Sourcer limit", kind:"err"});
      return;
    }
    try {
      await patch(`/api/employers/${encodeURIComponent(S.employer.employer_id)}/members/${encodeURIComponent(userId)}/quick-sourcer-limit`, {
        limit_override: limitOverride,
      });
      toast(limitOverride === null ? "Member now uses the organization default." : "Member Quick Sourcer limit saved.", {title:"Quick Sourcer limit"});
      await loadOrgAdmin();
    } catch(e) {
      toast(e.message || "Could not save the member limit.", {title:"Quick Sourcer limit", kind:"err"});
    }
  }
  // Team management lives on the Organization page; refresh it after any change.
  function afterTeamChange(){
    if (S.employer) loadOrgAdmin();
  }

  // Dedicated organization-admin page: org info, members & roles, usage/billing —
  // all scoped to the user's own organization and gated by their org role.
  const orgView = {id:null, tab:"members", query:"", role:"", team:"", expanded:"", activity:""};
  function workMetrics(items){
    return `<div class="work-metrics">${items.map(([label,n,icon,detail]) =>
      `<div><span class="work-icon"><i class="fas fa-${icon}" aria-hidden="true"></i></span>
        <div><span>${esc(label)}</span><b>${n == null ? "—" : esc(n.toLocaleString())}</b>
        ${detail ? `<small>${esc(detail)}</small>` : ""}</div></div>`).join("")}</div>`;
  }
  function workError(text){
    return `<div class="work-error" role="alert"><i class="fas fa-circle-exclamation"></i>${esc(text)}
      <button type="button" class="tp-btn" data-work-retry>Try again</button></div>`;
  }
  function labelWorkTables(parent){
    // Use the same headers when a narrow screen stacks the table cells.
    parent.querySelectorAll("table").forEach(table => {
      const labels = [...table.querySelectorAll("thead th")].map(th => th.textContent.trim());
      table.querySelectorAll("tbody tr").forEach(tr => {
        [...tr.cells].forEach((cell,i) => { if (labels[i]) cell.dataset.column = labels[i]; });
      });
    });
  }
  function wireOrgView(emp,members){
    const panel = $("#orgadmin-panel"), selected = S.selectedMedhuntCreditUsers;
    const rows = $$("#org-rows .org-row");
    const query = $("#org-search"), team = $("#org-team"), role = $("#org-role");
    const selectAll = $("#org-member-select-all");
    const detail = id => {
      orgView.expanded = id;
      rows.forEach(row => {
        const on = row.dataset.person === id;
        row.querySelector(".org-options").hidden = !on;
        row.querySelector(".org-more").setAttribute("aria-expanded",String(on));
      });
    };
    function syncSelection(){
      const shown = rows.filter(row => !row.hidden);
      const n = shown.filter(row => selected.has(row.dataset.person)).length;
      if (selectAll){
        selectAll.indeterminate = n > 0 && n < shown.length;
        selectAll.checked = shown.length > 0 && n === shown.length;
        selectAll.disabled = !shown.length;
      }
      $("#org-bulk").hidden = !selected.size;
      $("#org-selected").textContent = selected.size + " selected";
      panel.querySelectorAll("[data-org-member-select]").forEach(b => {b.checked = selected.has(b.dataset.orgMemberSelect);});
    }
    function filter(clearSelection){
      if (clearSelection) selected.clear();
      const q = clean(query.value).toLowerCase();
      Object.assign(orgView,{query:query.value,team:team.value,role:role.value});
      let count = 0;
      rows.forEach((row,i) => {
        const m = members[i], teams = m.teams || [];
        const inTeam = !team.value || (team.value === "none" ? !teams.length : teams.some(t => t.team_id === team.value));
        const inRole = !role.value || (m.is_owner ? "owner" : m.member_role) === role.value;
        row.hidden = !inTeam || !inRole || ![m.name,m.email].some(v => clean(v).toLowerCase().includes(q));
        if (!row.hidden) count++;
        else selected.delete(m.user_id);
      });
      $("#org-total").textContent = count.toLocaleString() + (count === 1 ? " member" : " members");
      $("#org-empty").hidden = count > 0;
      syncSelection();
    }
    query.value = orgView.query;
    role.value = orgView.role;
    if ([...team.options].some(o => o.value === orgView.team)) team.value = orgView.team;
    query.oninput = team.onchange = role.onchange = () => filter(true);
    $("#org-clear").onclick = () => {query.value = role.value = team.value = ""; filter(true);};
    $("#org-unselect").onclick = () => {selected.clear();syncSelection();};
    if (selectAll) selectAll.onchange = () => {
      selected.clear();
      if (selectAll.checked) rows.filter(r=>!r.hidden).forEach(r=>selected.add(r.dataset.person));
      syncSelection();
    };
    panel.querySelectorAll("[data-org-member-select]").forEach(b => b.onchange = () => {
      if (b.checked) selected.add(b.dataset.orgMemberSelect); else selected.delete(b.dataset.orgMemberSelect);
      syncSelection();
    });
    rows.forEach(row => row.querySelector(".org-more").onclick = () => {
      detail(orgView.expanded === row.dataset.person ? "" : row.dataset.person);
    });
    detail(orgView.expanded);
    filter(false);
    const loaders = {replies:loadMedhuntReplies,ceipal:loadMedhuntCeipalDeliveries,devices:loadMedhuntDevices};
    const reports = $$("#orgadmin-panel [data-org-report]");
    function activity(key){
      if (!reports.length) return;
      const name = reports.some(b=>b.dataset.orgReport===key) ? key : reports[0].dataset.orgReport;
      orgView.activity = name;
      reports.forEach(b => {
        const on = b.dataset.orgReport === name;
        b.setAttribute("aria-pressed",String(on));
        $("#oa-"+b.dataset.orgReport).hidden = !on;
      });
      const selector = "#org-medhunt-" + name, target = $(selector);
      if (!target.dataset.requested){
        target.dataset.requested = "1";
        loaders[name](selector,emp.employer_id).then(()=>labelWorkTables(target));
      }
    }
    reports.forEach(b=>b.onclick=()=>activity(b.dataset.orgReport));
    const nav = $$("#orgadmin-panel [data-org-tab]");
    function show(key){
      orgView.tab = nav.some(b => b.dataset.orgTab === key) ? key : "members";
      nav.forEach(b => {
        const on = b.dataset.orgTab === orgView.tab;
        b.setAttribute("aria-pressed",String(on));
        $("#oa-"+b.dataset.orgTab).hidden = !on;
      });
      if (orgView.tab === "activity") activity(orgView.activity);
    }
    nav.forEach(b=>b.onclick=()=>show(b.dataset.orgTab));
    panel.querySelectorAll("[data-team-view]").forEach(b=>b.onclick=()=>{
      team.value = b.dataset.teamView;
      role.value = query.value = "";
      filter(true);
      show("members");
      query.focus();
    });
    panel.querySelectorAll("[data-work-retry]").forEach(b=>b.onclick=loadOrgAdmin);
    labelWorkTables(panel);
    if (S.openSmsActivity){
      S.openSmsActivity=false;
      orgView.activity="replies";
      show("activity");
    } else show(orgView.tab);
  }
  async function loadOrgAdmin(){
    const box = $("#orgadmin-panel");
    if (!box) return;
    const request = S.orgAdminReq = (S.orgAdminReq || 0) + 1;
    box.setAttribute("aria-busy", "true");
    if (!box.childElementCount) box.innerHTML = loading("Loading your organization…");
    try {
      // Returning visitors already know their organization, so load its team
      // alongside the overview instead of waiting for an extra round trip.
      const knownOrgId = S.employer && S.employer.employer_id;
      const knownTeamPromise = knownOrgId ? Promise.all([
        get(`/api/employers/${knownOrgId}/members`),
        get(`/api/employers/${knownOrgId}/teams`),
      ]).catch(() => null) : null;
      let kpis = {};
      try {
        const dash = await get(employerDashboardPath()
          + (S.employer && S.employer.employer_id ? "&" : "?") + "summary_only=true");
        if (request !== S.orgAdminReq) return;
        S.employer = dash.employer || null;
        kpis = dash.kpis || {};
      } catch(err){ if (!S.employer) throw err; }
      if (request !== S.orgAdminReq) return;
      const emp = S.employer;
      if (!emp || !emp.employer_id){
        $("#org-actions").replaceChildren();
        $("#orgadmin-sub").textContent = "";
        box.innerHTML = `<div class="match-empty"><i class="fas fa-building"></i><h3>No organization yet</h3>
          <p>Create one from Job Orders to manage members, roles and usage.</p>
          <button class="btn primary" data-page="employer"><i class="fas fa-arrow-right"></i>Go to Job Orders</button></div>`;
        box.dataset.loaded = "true";
        return;
      }
      const [mem, teamData] = (knownOrgId === emp.employer_id && await knownTeamPromise)
        || await Promise.all([
          get(`/api/employers/${emp.employer_id}/members`),
          get(`/api/employers/${emp.employer_id}/teams`),
        ]);
      if (request !== S.orgAdminReq) return;
      if (orgView.id !== emp.employer_id){
        Object.assign(orgView,{id:emp.employer_id,tab:"members",query:"",role:"",team:"",expanded:"",activity:""});
        S.selectedMedhuntCreditUsers.clear();
      }
      const orgTeams = teamData.items || [];
      S.orgTeams = orgTeams;
      S.managedTeamIds = new Set(teamData.managed_team_ids || []);
      const currentMemberIds = new Set((mem.items || []).map(m => m.user_id));
      S.selectedMedhuntCreditUsers = new Set(
        [...S.selectedMedhuntCreditUsers].filter(id => currentMemberIds.has(id))
      );
      const perms = mem.permissions || {manage_members:false, manage_roles:false, analytics:false, settings:false};
      S.teamPerms = perms;
      const myRole = mem.my_role || "recruiter";
      const employerId = encodeURIComponent(emp.employer_id);
      const [zoomResult, atsResult, inviteResult, usageResult, creditsResult, smsResult] = await Promise.all([
        perms.settings ? get(`/api/integrations/zoom/status?employer_id=${employerId}`).catch(() => null) : null,
        perms.settings ? get(`/api/integrations/ats/status?employer_id=${employerId}`).catch(() => null) : null,
        perms.manage_members ? get(`/api/employers/${emp.employer_id}/invites`).catch(() => null) : null,
        perms.analytics ? get(`/api/employers/${emp.employer_id}/usage`).catch(() => null) : null,
        perms.medhunt_credits ? get(`/api/extension/medhunt/credits/team?employer_id=${employerId}`).catch(() => null) : null,
        perms.manage_members ? get(`/api/extension/medhunt/sms-senders?employer_id=${employerId}`).catch(() => null) : null,
      ]);
      if (request !== S.orgAdminReq) return;
      const zoomIntegration = zoomResult;
      const atsIntegrations = atsResult?.items || [];
      const invites = inviteResult?.items || [];
      const usage = usageResult;
      const medhuntCredits = creditsResult?.items || [];
      const medhuntSmsSenders = smsResult?.items || [];
      const medhuntCreditByUser = new Map(medhuntCredits.map(item => [item.user_id, item.balance]));
      const medhuntSmsSenderByUser = new Map(medhuntSmsSenders.map(item => [item.user_id, item]));
      const atsIntegrationByProvider = new Map(atsIntegrations.map(item => [item.provider, item]));
      const canBulkAdjustMedhuntCredits = perms.manage_roles && perms.medhunt_credits;
      const canSelectMembers = !!perms.manage_roles;
      const activeTeamOptions = orgTeams.filter(team => team.status === "active")
        .map(team => `<option value="${esc(team.team_id)}">${esc(team.name)}</option>`).join("");
      const roleCell = m => m.is_owner
        ? `<span class="badge accent">Owner</span>`
        : perms.manage_roles
          ? `<select class="tm-role" aria-label="Organization role" data-member-role="${esc(m.user_id)}">${
              ["recruiter","manager","admin"].map(r =>
                `<option value="${r}"${r === m.member_role ? " selected" : ""}>${ORG_ROLE_LABEL[r]}</option>`).join("")
            }</select>`
          : `<span class="badge">${esc(m.role_label || ORG_ROLE_LABEL[m.member_role] || m.member_role)}</span>`;
      const memberRows = (mem.items || []).map(m => {
        const sms = medhuntSmsSenderByUser.get(m.user_id) || {};
        const messagingStatus = m.messaging_status || sms.messaging_status || "disabled";
        const teamNames = (m.teams || []).map(t => `${t.team_name}${t.status === "paused" ? " (paused)" : ""}`).join(", ") || "Unassigned";
        const qsLimitCell = perms.settings
          ? `<div><h4>Quick Sourcer limit</h4><div class="row items-center wrap" style="gap:6px">
              <input class="input" type="number" min="1" max="80" inputmode="numeric" style="width:92px;padding:7px"
                value="${m.quick_sourcer_limit_override == null ? "" : Number(m.quick_sourcer_limit_override)}"
                placeholder="${Number(mem.organization_quick_sourcer_limit || 10)}"
                aria-label="Custom Quick Sourcer limit for ${esc(m.email || m.name || "member")}"
                data-member-qs-limit-input="${esc(m.user_id)}">
              <button class="btn ghost small" data-member-qs-limit-save="${esc(m.user_id)}">Save</button>
            </div><div class="cell-sub">Blank uses org default: ${Number(mem.organization_quick_sourcer_limit || 10)}</div></div>`
          : "";
        const label = m.name || m.email || "Teammate";
        const role = m.is_owner ? "owner" : m.member_role;
        const initials = label.split("@")[0].split(/[ ._-]+/).filter(Boolean).slice(0,2).map(w=>w[0]).join("").toUpperCase();
        const number = medhuntCreditByUser.get(m.user_id);
        const balance = creditsResult ? Number(number || 0).toLocaleString() : "—";
        const id = esc(m.user_id);
        return `<div class="org-row" data-person="${id}">
          <div class="org-line">
            ${canSelectMembers ? `<input type="checkbox" aria-label="Select ${esc(label)}" data-org-member-select="${id}">` : ""}
            <div class="org-person"><span class="org-initials">${esc(initials)}</span>
              <div><strong>${esc(label)}</strong>${m.name ? `<small>${esc(m.email)}</small>` : ""}</div></div>
            <span class="org-role ${esc(role)}">${esc(ORG_ROLE_LABEL[role] || m.role_label || role)}</span>
            <span class="org-team-name">${esc(teamNames)}</span>
            ${perms.medhunt_credits ? `<span class="org-balance"><i class="fas fa-coins" aria-hidden="true"></i>${balance}</span>` : ""}
            <button class="org-more" type="button" aria-controls="org-detail-${id}" aria-label="Details for ${esc(label)}" aria-expanded="false"><i class="fas fa-chevron-down"></i></button>
          </div>
          <div class="org-options" id="org-detail-${id}" hidden>
            <div><h4>Organization role</h4>${roleCell(m)}</div>
                    ${["owner","admin"].includes(myRole) ? `<div><h4>Extension access</h4><select class="tm-role" data-member-extension="${esc(m.user_id)}" ${m.is_owner || (myRole === "admin" && m.member_role === "admin") ? "disabled" : ""} aria-label="Extension access for ${esc(m.email || m.name || "member")}"><option value="enabled"${m.medhunt_extension_enabled ? " selected" : ""}>Allowed</option><option value="disabled"${!m.medhunt_extension_enabled ? " selected" : ""}>Paused</option></select></div>` : ""}
        <div><h4>Team membership</h4><span class="badge">${esc(teamNames)}</span>
          ${m.can_manage_member ? `<button class="btn ghost small" data-member-teams="${esc(m.user_id)}" data-member-email="${esc(m.email || m.name || "member")}"><i class="fas fa-people-group"></i>Manage</button>` : ""}</div>
        ${qsLimitCell}
        ${perms.settings && atsResult ? `<div><h4>Candidate ATS</h4><select class="tm-role" aria-label="Candidate ATS" data-member-ats="${esc(m.user_id)}">
          <option value="" disabled${!m.ats_destination ? " selected" : ""}>No ATS selected</option>
          ${["nexus","ceipal"].map(provider => {
            const connected = !!atsIntegrationByProvider.get(provider)?.connected;
            const selected = m.ats_destination === provider;
            return `<option value="${provider}"${selected ? " selected" : ""}${!connected && !selected ? " disabled" : ""}>${provider === "ceipal" ? "CEIPAL" : "Nexus"}${connected ? "" : " (not connected)"}</option>`;
          }).join("")}</select></div>` : ""}
        ${perms.medhunt_credits ? `<div><h4>Extension credits</h4><b>${balance}</b>
          ${m.can_manage_member ? `<button class="btn ghost small" data-medhunt-credit-grant="${esc(m.user_id)}" data-medhunt-credit-email="${esc(m.email || "user")}"><i class="fas fa-plus"></i>Grant</button>` : ""}</div>` : ""}
        ${perms.manage_members ? `<div><h4>Zoom messaging</h4><div>${esc(!smsResult ? "Status unavailable" : sms.sender_number || "Not configured")}</div>
          <span class="status-pill ${messagingStatus === "enabled" ? "ok" : messagingStatus === "paused" ? "warn" : "no"}">${esc(messagingStatus)}</span>
          ${smsResult && m.can_manage_member ? `<button class="btn ghost small" data-medhunt-sms-sender="${esc(m.user_id)}" data-medhunt-sms-email="${esc(m.email || "user")}"><i class="fas fa-phone"></i>Set sender</button>
          ${sms.sender_number ? `<button class="btn ghost small" data-medhunt-messaging-status="${messagingStatus === "enabled" ? "paused" : "enabled"}" data-medhunt-messaging-user="${esc(m.user_id)}">${messagingStatus === "enabled" ? "Pause" : "Allow"}</button>` : ""}` : ""}</div>` : ""}
        <div class="org-remove">${(m.can_manage_member && !m.is_owner)
          ? `<button class="btn small danger" data-member-remove="${esc(m.user_id)}" title="Remove from organization"><i class="fas fa-user-minus"></i>Remove member</button>` : ""}</div>

          </div>
        </div>`;
      }).join("");
      const inviteRows = invites.map(i => `<tr>
        <td><div class="cell-name">${esc(i.email)}</div><div class="cell-sub">Invitation pending</div></td>
        <td><span class="badge">${esc(ORG_ROLE_LABEL[i.role] || i.role)}</span></td>
        <td class="td-actions"><button class="btn small" data-invite-revoke="${esc(i.invite_id)}" title="Revoke"><i class="fas fa-xmark"></i></button></td>
      </tr>`).join("");

      const members = mem.items || [];
      const reports = [
        perms.analytics && S.features.medhunt_backend && ["replies","SMS conversations"],
        perms.analytics && ["ceipal","CEIPAL deliveries"],
        perms.manage_roles && S.features.medhunt_backend && ["devices","Extension devices"]
      ].filter(Boolean);
      const tabs = [["members","Members","user-group"],["teams","Teams","people-group"],
        perms.manage_members && ["invites","Invitations","envelope"],
        perms.analytics && ["usage","Usage","chart-column"],
        perms.settings && ["integrations","Integrations","plug"],
        reports.length && ["activity","Activity","clock-rotate-left"]].filter(Boolean);
      $("#orgadmin-sub").textContent = "Manage people, access and connected services.";
      $("#org-actions").innerHTML = perms.manage_members ?
        '<button class="tp-btn tp-primary" id="oa-invite"><i class="fas fa-user-plus"></i>Invite teammate</button>' : "";
      box.innerHTML = `
        <div class="org-profile work-card">
          <span class="org-building"><i class="far fa-building"></i></span>
          <div><h2>${esc(emp.org_name)}${emp.is_verified ? '<i class="fas fa-circle-check" title="Verified organization" aria-label="Verified organization"></i>' : ""}</h2>
            <p>${esc([emp.org_type, [emp.city,emp.state_code].filter(Boolean).join(", ")].filter(Boolean).join(" · "))}</p></div>
          <span class="org-role ${esc(myRole)}">${esc(ORG_ROLE_LABEL[myRole] || myRole)}</span>
          ${perms.settings ? '<button class="tp-btn" id="oa-edit"><i class="fas fa-pen"></i>Edit organization</button>' : ""}
        </div>
        ${workMetrics([["Members",members.length,"user-group"],["Teams",orgTeams.length,"layer-group"],
          ["Total jobs",kpis.jobs,"briefcase"],["Applications",kpis.applications,"file-lines"]])}
        <nav class="work-tabs" aria-label="Organization sections">${tabs.map(([id,label,icon]) =>
          `<button data-org-tab="${id}"><i class="fas fa-${icon}"></i>${label}${id==="invites" && invites.length ? `<b>${invites.length}</b>` : ""}</button>`).join("")}</nav>
        <section id="oa-members" class="work-card org-list ${canSelectMembers?"selectable":""} ${perms.medhunt_credits?"balances":""}">
          <div class="org-tools"><h2 id="org-total" aria-live="polite"></h2>
            <label class="tp-search"><i class="fas fa-magnifying-glass"></i>
              <input type="search" id="org-search" placeholder="Search name or email" aria-label="Search members"></label>
            <select id="org-role" aria-label="Filter members by role"><option value="">All roles</option>
              ${Object.entries(ORG_ROLE_LABEL).map(([v,l])=>`<option value="${v}">${l}</option>`).join("")}</select>
            <select id="org-team" aria-label="Filter members by team"><option value="">All teams</option>
              ${orgTeams.map(t=>`<option value="${esc(t.team_id)}">${esc(t.name)}</option>`).join("")}<option value="none">Unassigned</option></select>
          </div>
          ${perms.medhunt_credits && !creditsResult ? workError("Extension balances are unavailable.") : ""}
          <div id="org-bulk" hidden>
            <div class="org-bulk-title"><strong id="org-selected"></strong><button id="org-unselect">Clear selection</button></div>
                      ${perms.manage_roles && activeTeamOptions ? `<div class="medhunt-credit-bulkbar">
            <label for="org-team-bulk-target">Move selected to</label>
            <select id="org-team-bulk-target">${activeTeamOptions}</select>
            <label for="org-team-bulk-role">Team access</label>
            <select id="org-team-bulk-role"><option value="member">Member</option><option value="manager">Team manager</option></select>
            <button class="btn ghost small" id="org-team-bulk-move"><i class="fas fa-people-arrows"></i>Move to team</button>
          </div>` : ""}
          ${canBulkAdjustMedhuntCredits && creditsResult ? `<div class="medhunt-credit-bulkbar">
            <label for="medhunt-credit-bulk-amount">Credits per person</label>
            <input id="medhunt-credit-bulk-amount" type="number" min="1" max="10000" value="25" inputmode="numeric">
            <input id="medhunt-credit-bulk-note" type="text" maxlength="300" placeholder="Reason (optional)" aria-label="Bulk adjustment reason">
            <button class="btn ghost small" id="medhunt-credit-bulk-add"><i class="fas fa-plus"></i>Add</button>
            <button class="btn ghost small" id="medhunt-credit-bulk-remove"><i class="fas fa-minus"></i>Remove</button>
            <label for="medhunt-credit-bulk-set-amount">Set balance to</label>
            <input id="medhunt-credit-bulk-set-amount" type="number" min="0" max="10000" value="0" inputmode="numeric">
            <button class="btn ghost small" id="medhunt-credit-bulk-set"><i class="fas fa-equals"></i>Set balance</button>
          </div>` : ""}

          </div>
          <div class="org-line org-labels">
            ${canSelectMembers ? '<input type="checkbox" id="org-member-select-all" aria-label="Select all visible members">' : ""}
            <span>Member</span><span>Role</span><span>Team</span>${perms.medhunt_credits?"<span>Extension credits</span>":""}<span></span>
          </div>
          <div id="org-rows">${memberRows}</div>
          <div id="org-empty" hidden>${poolEmpty("magnifying-glass","No matching members","Try a different name, role or team.","org-clear","Clear filters")}</div>
        </section>
        <section id="oa-teams" class="work-card work-pad" hidden>
          <div class="team-head"><h2>Teams</h2>${teamData.can_create ? '<button class="tp-btn" id="oa-team-create"><i class="fas fa-plus"></i>Create team</button>' : ""}</div>
          <p class="team-note">Managers can manage members and messaging within their assigned teams.</p>
          <div class="org-team-cards">${orgTeams.map(t=>`<button data-team-view="${esc(t.team_id)}">
            <span class="work-icon"><i class="fas fa-people-group"></i></span><strong>${esc(t.name)}</strong>
            <small>${t.member_count} member${t.member_count===1?"":"s"} · ${esc(t.status)}</small><span>View members <i class="fas fa-arrow-right"></i></span></button>`).join("") ||
            poolEmpty("people-group","No teams yet","Teams group members for access and reporting.")}</div>
        </section>
        ${perms.manage_members ? `<section id="oa-invites" class="work-card work-pad" hidden><h2>Pending invitations</h2>
          ${!inviteResult ? workError("Invitations are unavailable.") : inviteRows ? `<div class="table-wrap"><table class="table"><thead><tr><th>Email</th><th>Role</th><th>Revoke</th></tr></thead>
          <tbody>${inviteRows}</tbody></table></div>` : emptyState("No pending invitations","New invitations will appear here.","fa-envelope")}</section>` : ""}
        ${perms.analytics ? `<section id="oa-usage" hidden>
          ${usage ? workMetrics([["Team credits left",usage.totals.credits,"coins"],["Contacts revealed",usage.totals.reveals,"address-card"],
            ["Extension enrichments",usage.totals.medhunt_enriched,"puzzle-piece"]]) : workError("Usage figures are unavailable.")}
                  ${usage ? `<div class="work-card work-pad"><h2>Member usage</h2>
          <div class="table-wrap"><table class="table">
            <thead><tr><th>Member</th><th>Role</th><th>Credits left</th><th>Contacts revealed</th><th>MedHunt enriched</th></tr></thead>
            <tbody>${usage.members.map(m => `<tr>
              <td><div class="cell-name">${esc(m.name || m.email || "—")}</div><div class="cell-sub">${esc(m.email || "")}</div></td>
              <td><span class="badge">${esc(m.role_label || ORG_ROLE_LABEL[m.role] || m.role)}</span></td>
              <td><b>${Number(m.credits).toLocaleString()}</b></td>
              <td>${Number(m.reveals).toLocaleString()}</td>
              <td>${Number(m.medhunt_enriched || 0).toLocaleString()}</td></tr>`).join("")}</tbody></table></div>
          <p class="team-note">${Number(usage.totals.credits).toLocaleString()} credits across the team · ${Number(usage.totals.reveals).toLocaleString()} contacts revealed. Need more credits? Contact your MedHunt administrator.</p></div>` : ""}

        </section>` : ""}
        ${perms.settings ? `<section id="oa-integrations" hidden>
                  ${!zoomResult ? workError("Zoom status is unavailable.") : perms.settings ? `<div class="work-card work-pad">
          <div class="team-head"><h2>Zoom Phone integration</h2><div>
            ${zoomIntegration?.connected
              ? `<button class="btn ghost small" id="oa-zoom-sync"><i class="fas fa-rotate"></i>Sync users</button>
                 <button class="btn ghost small danger" id="oa-zoom-disconnect"><i class="fas fa-link-slash"></i>Disconnect</button>`
              : `<button class="btn primary small" id="oa-zoom-connect"><i class="fas fa-link"></i>Connect Zoom</button>`}
          </div></div>
          <p class="team-note">${zoomIntegration?.connected
            ? `Connected${zoomIntegration.zoom_account_id ? ` · account ${esc(zoomIntegration.zoom_account_id)}` : ""}. Sync matches Zoom Phone users to organization members by email. New senders require approval in Members.`
            : zoomIntegration?.configured === false
              ? "Zoom OAuth credentials must be configured in MedHunt before an organization can connect."
              : "Connect once as a Zoom account administrator, then sync member phone numbers automatically."}</p>
          ${zoomIntegration?.last_error ? `<div class="notice warn">${esc(zoomIntegration.last_error)}</div>` : ""}
        </div>` : ""}

        ${!atsResult ? workError("ATS status is unavailable.") : perms.settings ? `<div class="work-card work-pad">
          <div class="team-head"><div><h2>ATS integrations</h2>
            <p class="team-note">Connect the ATS accounts used by this organization. Credentials are encrypted and used only by the backend.</p></div></div>
          <div class="admin-chips">${["nexus", "ceipal"].map(provider => {
            const integration = atsIntegrationByProvider.get(provider) || {provider, connected:false, status:"not_connected", settings:{}};
            const label = provider === "ceipal" ? "CEIPAL" : "Nexus";
            return `<div class="integration-card">
              <div><b>${label}</b> <span class="status-pill ${integration.connected ? "ok" : integration.status === "error" ? "warn" : "no"}">${esc((integration.status || "not connected").replaceAll("_"," "))}</span></div>
              <div class="cell-sub">${integration.connected
                ? esc(integration.settings?.email || integration.settings?.org_code || integration.settings?.base_url || "Connected")
                : `Connect ${label} for candidate delivery.`}</div>
              ${integration.last_error ? `<div class="notice warn">${esc(integration.last_error)}</div>` : ""}
              <div style="margin-top:8px">
                <button class="btn ${integration.connected ? "ghost" : "primary"} small" data-ats-configure="${provider}"><i class="fas fa-link"></i>${integration.connected ? "Edit" : "Connect"}</button>
                ${integration.connected ? `<button class="btn ghost small" data-ats-test="${provider}"><i class="fas fa-plug-circle-check"></i>Test</button>
                  <button class="btn ghost small danger" data-ats-disconnect="${provider}"><i class="fas fa-link-slash"></i>Disconnect</button>` : ""}
              </div>
            </div>`;
          }).join("")}</div>
        </div>` : ""}


        </section>` : ""}
        ${reports.length ? `<section id="oa-activity" class="work-card work-pad" hidden>
          <div class="tp-switch">${reports.map(([key,label])=>`<button data-org-report="${key}">${label}</button>`).join("")}</div>
                  ${perms.analytics && S.features.medhunt_backend ? `<div class="org-report" id="oa-replies" hidden><h2>SMS conversations</h2><p class="team-note">Review who contacted each candidate, see replies and recruiter follow-up, and reassign unanswered replies.</p><div id="org-medhunt-replies"></div></div>` : ""}
        ${perms.analytics ? `<div class="org-report" id="oa-ceipal" hidden><h2>CEIPAL delivery activity</h2><p class="team-note">See which enriched candidates were added to CEIPAL, already existed there, or failed to upload.</p><div id="org-medhunt-ceipal"></div></div>` : ""}
        ${perms.manage_roles && S.features.medhunt_backend ? `<div class="org-report" id="oa-devices" hidden><h2>Extension devices</h2><p class="team-note">See who uses multiple devices and approve requests after a revoked installation signs in again.</p><div id="org-medhunt-devices"></div></div>` : ""}

        </section>` : ""}
      `;
      box.dataset.loaded = "true";
      const ed = $("#oa-edit"); if (ed) ed.onclick = () => editOrg(emp);
      $$("#orgadmin-panel [data-ats-configure]").forEach(b => b.onclick = () => configureAtsIntegration(
        b.dataset.atsConfigure, emp.employer_id, atsIntegrationByProvider.get(b.dataset.atsConfigure) || {}));
      $$("#orgadmin-panel [data-ats-test]").forEach(b => b.onclick = () => testAtsIntegration(b.dataset.atsTest, emp.employer_id));
      $$("#orgadmin-panel [data-ats-disconnect]").forEach(b => b.onclick = () => disconnectAtsIntegration(b.dataset.atsDisconnect, emp.employer_id));
      const zoomConnect = $("#oa-zoom-connect"); if (zoomConnect) zoomConnect.onclick = () => connectOrganizationZoom(emp.employer_id);
      const zoomSync = $("#oa-zoom-sync"); if (zoomSync) zoomSync.onclick = () => syncOrganizationZoom(emp.employer_id);
      const zoomDisconnect = $("#oa-zoom-disconnect"); if (zoomDisconnect) zoomDisconnect.onclick = () => disconnectOrganizationZoom(emp.employer_id);
      const createTeam = $("#oa-team-create"); if (createTeam) createTeam.onclick = () => createOrganizationTeam(emp.employer_id);
      const iv = $("#oa-invite"); if (iv) iv.onclick = inviteTeammate;
      $$("#orgadmin-panel [data-member-remove]").forEach(b => b.onclick = () => removeTeammate(b.dataset.memberRemove));
      $$("#orgadmin-panel [data-invite-revoke]").forEach(b => b.onclick = () => revokeInvite(b.dataset.inviteRevoke));
      $$("#orgadmin-panel [data-member-role]").forEach(s => s.onchange = () => setMemberRole(s.dataset.memberRole, s.value));
      $$("#orgadmin-panel [data-member-extension]").forEach(s => s.onchange = () => setMemberExtensionAccess(s.dataset.memberExtension, s.value === "enabled", emp.employer_id));
      $$("#orgadmin-panel [data-member-qs-limit-save]").forEach(b => b.onclick = () =>
        setMemberQuickSourcerLimit(b.dataset.memberQsLimitSave));
      $$("#orgadmin-panel [data-member-ats]").forEach(s => s.onchange = () => setMemberAtsRoute(
        s.dataset.memberAts, s.value, emp.employer_id));
      $$("#orgadmin-panel [data-member-teams]").forEach(b => b.onclick = () => manageMemberTeams(
        b.dataset.memberTeams, b.dataset.memberEmail, emp.employer_id,
        (mem.items || []).find(m => m.user_id === b.dataset.memberTeams)?.teams || []));
      $$("#orgadmin-panel [data-medhunt-credit-grant]").forEach(b => b.onclick = () => grantMedhuntExtensionCredits(
        b.dataset.medhuntCreditGrant, b.dataset.medhuntCreditEmail, emp.employer_id));
      const bulkMoveTeam = $("#org-team-bulk-move");
      if (bulkMoveTeam) bulkMoveTeam.onclick = () => bulkMoveOrganizationMembers(emp.employer_id);
      const bulkAdd = $("#medhunt-credit-bulk-add");
      const bulkRemove = $("#medhunt-credit-bulk-remove");
      const bulkSet = $("#medhunt-credit-bulk-set");
      if (bulkAdd) bulkAdd.onclick = () => bulkAdjustMedhuntExtensionCredits(emp.employer_id, 1);
      if (bulkRemove) bulkRemove.onclick = () => bulkAdjustMedhuntExtensionCredits(emp.employer_id, -1);
      if (bulkSet) bulkSet.onclick = () => bulkSetMedhuntExtensionCredits(emp.employer_id);
      $$("#orgadmin-panel [data-medhunt-sms-sender]").forEach(b => b.onclick = () => configureMedhuntSmsSender(
        b.dataset.medhuntSmsSender, b.dataset.medhuntSmsEmail, emp.employer_id,
        medhuntSmsSenderByUser.get(b.dataset.medhuntSmsSender) || {}));
      $$("#orgadmin-panel [data-medhunt-messaging-status]").forEach(b => b.onclick = () => setMedhuntMessagingStatus(
        b.dataset.medhuntMessagingUser, b.dataset.medhuntMessagingStatus, emp.employer_id));
      wireOrgView(emp,members);
    } catch(e) {
      if (request === S.orgAdminReq) {
        $("#org-actions").replaceChildren();
        box.innerHTML = workError("Couldn’t load the organization.");
        box.querySelector("[data-work-retry]").onclick = loadOrgAdmin;
      }
    } finally {
      if (request === S.orgAdminReq) box.removeAttribute("aria-busy");
    }
  }


  async function configureMedhuntSmsSender(userId, email, employerId, current={}){
    const v = await formDialog({
      title: `SMS sender · ${email}`,
      intro: "Assign this teammate's Zoom Phone number and the Zoom user ID that owns it. Candidate messages and replies will use this sender.",
      submit: "Save sender",
      fields: [
        {name:"sender_number", label:"Zoom Phone number", type:"tel", required:true, value:current.sender_number || ""},
        {name:"zoom_user_id", label:"Zoom user ID", type:"text", required:true, value:current.zoom_user_id || ""},
      ],
    });
    if (!v) return;
    try {
      await put(`/api/extension/medhunt/sms-senders/${encodeURIComponent(userId)}?employer_id=${encodeURIComponent(employerId)}`, {
        sender_number:v.sender_number, zoom_user_id:v.zoom_user_id,
      });
      toast("SMS sender saved.", {title:"Extension messaging"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not save the SMS sender.", {title:"Extension messaging", kind:"err"}); }
  }

  async function connectOrganizationZoom(employerId){
    try {
      const result = await get(`/api/integrations/zoom/connect?employer_id=${encodeURIComponent(employerId)}`);
      window.location.assign(result.authorization_url);
    } catch(e){ toast(e.message || "Could not start the Zoom connection.", {title:"Zoom Phone", kind:"err"}); }
  }

  async function syncOrganizationZoom(employerId){
    try {
      const result = await post(`/api/integrations/zoom/sync?employer_id=${encodeURIComponent(employerId)}`, {});
      toast(`Matched ${Number(result.matched_members || 0)} members and configured ${Number(result.configured_senders || 0)} senders.`, {title:"Zoom sync complete"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not sync Zoom users.", {title:"Zoom Phone", kind:"err"}); }
  }

  async function disconnectOrganizationZoom(employerId){
    if (!await confirmDialog({title:"Disconnect Zoom", body:"New messages will stop until Zoom is connected again.", confirm:"Disconnect", danger:true})) return;
    try {
      await del(`/api/integrations/zoom?employer_id=${encodeURIComponent(employerId)}`);
      toast("Zoom disconnected.", {title:"Zoom Phone"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not disconnect Zoom.", {title:"Zoom Phone", kind:"err"}); }
  }

  async function configureAtsIntegration(provider, employerId, current={}){
    const settings = current.settings || {};
    const secrets = current.secret_fields || {};
    const isCeipal = provider === "ceipal";
    const fields = isCeipal ? [
      {name:"base_url", label:"CEIPAL API URL", type:"url", required:true, wide:true, value:settings.base_url || "https://api.ceipal.com"},
      {name:"email", label:"CEIPAL login email", type:"email", required:true, value:settings.email || ""},
      {name:"password", label:"Password", type:"password", required:!secrets.password, hint:secrets.password ? "leave blank to keep saved password" : ""},
      {name:"api_key", label:"API key", type:"password", required:!secrets.api_key, hint:secrets.api_key ? "leave blank to keep saved key" : ""},
    ] : [
      {name:"base_url", label:"Nexus API URL", type:"url", required:true, wide:true, value:settings.base_url || "https://api-nexus.laboredge.com:9000"},
      {name:"auth_method", label:"Authentication", type:"select", required:true, value:settings.auth_method || "password", options:[["password","Username and password"],["client_credentials","Client credentials"],["static","Static token"]]},
      {name:"token_url", label:"Token URL", type:"url", wide:true, value:settings.token_url || "https://api-nexus.laboredge.com/auth/oauth2/token"},
      {name:"token_payload_style", label:"Token request format", type:"select", value:settings.token_payload_style || "form", options:[["form","Form"],["json","JSON"]]},
      {name:"org_code", label:"Organization code", value:settings.org_code || ""},
      {name:"username", label:"Username", value:settings.username || ""},
      {name:"password", label:"Password", type:"password", hint:secrets.password ? "leave blank to keep saved password" : ""},
      {name:"client_id", label:"Client ID", value:settings.client_id || ""},
      {name:"client_secret", label:"Client secret", type:"password", hint:secrets.client_secret ? "leave blank to keep saved secret" : ""},
      {name:"token_basic", label:"Basic token", type:"password", hint:secrets.token_basic ? "leave blank to keep saved token" : ""},
      {name:"static_token", label:"Static access token", type:"password", hint:secrets.static_token ? "leave blank to keep saved token" : ""},
      {name:"resume_doc_type_id", label:"Resume document type ID", value:settings.resume_doc_type_id || ""},
      {name:"default_profile", label:"Default candidate profile (JSON)", type:"textarea", wide:true, required:true, value:JSON.stringify(settings.default_profile || {}, null, 2)},
    ];
    const label = isCeipal ? "CEIPAL" : "Nexus";
    const values = await formDialog({
      title:`Connect ${label}`,
      intro:`These credentials belong to this organization and are encrypted before storage. Existing secrets remain unchanged when their fields are left blank.`,
      submit:current.connected ? "Update connection" : "Save connection",
      fields,
    });
    if (!values) return;
    try {
      await put(`/api/integrations/ats/${provider}?employer_id=${encodeURIComponent(employerId)}`, {settings:values});
      toast(`${label} connection saved.`, {title:"ATS integrations"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || `Could not connect ${label}.`, {title:"ATS integrations", kind:"err"}); }
  }

  async function setMemberExtensionAccess(userId, enabled, employerId){
    try {
      await patch(`/api/employers/${encodeURIComponent(employerId)}/members/${encodeURIComponent(userId)}/extension-access`, {enabled});
      toast(enabled ? "Extension access enabled. The member can sign in again." : "Extension access paused. Existing sign-ins were revoked.", {title:"Extension access"});
      await loadOrgAdmin();
    } catch(e){
      toast(e.message || "Could not update extension access.", {title:"Extension access", kind:"err"});
      await loadOrgAdmin();
    }
  }

  async function setMemberAtsRoute(userId, provider, employerId){
    try {
      await patch(`/api/integrations/ats/members/${encodeURIComponent(userId)}?employer_id=${encodeURIComponent(employerId)}`, {provider});
      toast(`Future enriched candidates will be sent to ${provider === "ceipal" ? "CEIPAL" : "Nexus"}.`, {title:"Candidate ATS updated"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not update the member ATS.", {title:"Candidate ATS", kind:"err"}); await loadOrgAdmin(); }
  }

  async function testAtsIntegration(provider, employerId){
    const label = provider === "ceipal" ? "CEIPAL" : "Nexus";
    try {
      await post(`/api/integrations/ats/${provider}/test?employer_id=${encodeURIComponent(employerId)}`, {});
      toast(`${label} authentication succeeded.`, {title:"ATS connection tested"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || `${label} authentication failed.`, {title:"ATS connection test", kind:"err"}); await loadOrgAdmin(); }
  }

  async function disconnectAtsIntegration(provider, employerId){
    const label = provider === "ceipal" ? "CEIPAL" : "Nexus";
    if (!await confirmDialog({title:`Disconnect ${label}`, body:`Candidate delivery to this organization's ${label} account will stop.`, confirm:"Disconnect", danger:true})) return;
    try {
      await del(`/api/integrations/ats/${provider}?employer_id=${encodeURIComponent(employerId)}`);
      toast(`${label} disconnected.`, {title:"ATS integrations"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || `Could not disconnect ${label}.`, {title:"ATS integrations", kind:"err"}); }
  }

  async function setMedhuntMessagingStatus(userId, status, employerId){
    const verb = status === "enabled" ? "allow" : "pause";
    if (!await confirmDialog({
      title: `${verb === "allow" ? "Allow" : "Pause"} messaging`,
      body: `${verb === "allow" ? "This member will be able to send Zoom messages." : "This member will immediately be blocked from sending new Zoom messages and replies."}`,
      confirm: verb === "allow" ? "Allow" : "Pause",
      danger: verb !== "allow",
    })) return;
    try {
      await patch(`/api/extension/medhunt/messaging-permissions/${encodeURIComponent(userId)}?employer_id=${encodeURIComponent(employerId)}`, {status, reason:"Changed from Organization settings"});
      toast(`Messaging ${status}.`, {title:"Zoom messaging"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not update messaging access.", {title:"Zoom messaging", kind:"err"}); }
  }

  async function createOrganizationTeam(employerId){
    const v = await formDialog({
      title:"Create team",
      intro:"Managers assigned to this team will only manage its members, conversations and messaging access.",
      submit:"Create team",
      fields:[{name:"name", label:"Team name", type:"text", required:true, maxlength:160, placeholder:"Nursing — East"}],
    });
    if (!v) return;
    try {
      await post(`/api/employers/${encodeURIComponent(employerId)}/teams`, {name:v.name.trim()});
      toast("Team created.", {title:"Organization teams"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not create the team.", {title:"Organization teams", kind:"err"}); }
  }

  async function manageMemberTeams(userId, email, employerId, currentTeams=[]){
    const teams = (S.orgTeams || []).filter(team => S.teamPerms?.manage_roles || S.managedTeamIds?.has(team.team_id));
    if (!teams.length){
      toast("Create a team before assigning members.", {title:"Organization teams", kind:"err"});
      return;
    }
    const currentIds = new Set(currentTeams.filter(t => t.status === "active").map(t => t.team_id));
    const options = teams.map(team => ({
      value:team.team_id,
      label:`${team.name}${(team.manager_user_ids || []).includes(userId) ? " (manager)" : ""}`,
    }));
    const v = await formDialog({
      title:`Team assignment · ${email}`,
      intro:"Choose a team and the member's access inside that team. Organization admins can assign team managers; team managers can assign members.",
      submit:"Save assignment",
      fields:[
        {name:"team_id", label:"Team", type:"select", required:true, value:options[0]?.value || "", options},
        {name:"action", label:"Action", type:"select", required:true, value:"active", options:[
          {value:"active", label:"Add or activate"},
          {value:"paused", label:"Pause team access"},
          {value:"remove", label:"Remove from team"},
        ]},
        {name:"team_role", label:"Team access", type:"select", required:true, value:"member", options:[
          {value:"member", label:"Member"},
          ...(S.teamPerms?.manage_roles ? [{value:"manager", label:"Team manager"}] : []),
        ]},
      ],
    });
    if (!v) return;
    try {
      const path = `/api/employers/${encodeURIComponent(employerId)}/teams/${encodeURIComponent(v.team_id)}/members`;
      if (v.action === "remove") {
        await del(`${path}/${encodeURIComponent(userId)}`);
        toast("Member removed from team.", {title:"Organization teams"});
      } else {
        await post(path, {user_id:userId, team_role:v.team_role || "member", status:v.action});
        const message = v.action === "paused" ? "Team access paused."
          : currentIds.has(v.team_id) ? "Team access updated." : "Member assigned to team.";
        toast(message, {title:"Organization teams"});
      }
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not update the team assignment.", {title:"Organization teams", kind:"err"}); }
  }

  async function bulkMoveOrganizationMembers(employerId){
    const userIds = [...S.selectedMedhuntCreditUsers];
    const teamId = $("#org-team-bulk-target")?.value || "";
    const teamRole = $("#org-team-bulk-role")?.value || "member";
    if (!userIds.length){
      toast("Select at least one organization member.", {title:"Organization teams", kind:"err"});
      return;
    }
    if (!teamId){
      toast("Choose a destination team.", {title:"Organization teams", kind:"err"});
      return;
    }
    const team = (S.orgTeams || []).find(item => item.team_id === teamId);
    if (!confirm(`Move ${userIds.length} selected member${userIds.length === 1 ? "" : "s"} to ${team?.name || "this team"}? Their access to other teams, including the legacy General team, will be removed.`)) return;
    try {
      await post(`/api/employers/${encodeURIComponent(employerId)}/teams/${encodeURIComponent(teamId)}/members/bulk`, {
        user_ids:userIds, team_role:teamRole, mode:"move",
      });
      S.selectedMedhuntCreditUsers.clear();
      toast(`${userIds.length} member${userIds.length === 1 ? "" : "s"} moved to ${team?.name || "the selected team"}.`, {title:"Organization teams"});
      await loadOrgAdmin();
    } catch(e){
      toast(e.message || "Could not move the selected members.", {title:"Organization teams", kind:"err"});
    }
  }

  async function grantMedhuntExtensionCredits(userId, email, employerId){
    const v = await formDialog({
      title: `Grant extension credits · ${email}`,
      intro: "These credits are separate from contact-reveal credits. One credit covers one new candidate enrichment lookup; cached contact results do not use credits.",
      submit: "Grant credits",
      fields: [
        {name:"amount", label:"Credits to add", type:"number", required:true, min:1, max:10000, value:"25"},
        {name:"note", label:"Note (optional)", type:"text", value:""},
      ],
    });
    if (!v) return;
    try {
      const result = await post(`/api/extension/medhunt/credits/team/${encodeURIComponent(userId)}/grant?employer_id=${encodeURIComponent(employerId)}`, {
        amount: Number(v.amount), note: v.note || "",
      });
      toast(`Balance is now ${Number(result.balance).toLocaleString()} extension credits.`, {title:"Extension credits updated"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not grant extension credits.", {title:"Extension credits", kind:"err"}); }
  }

  async function bulkAdjustMedhuntExtensionCredits(employerId, direction){
    const userIds = [...S.selectedMedhuntCreditUsers];
    if (!userIds.length){ toast("Select at least one team member.", {title:"Extension credits", kind:"err"}); return; }
    const amount = Number($("#medhunt-credit-bulk-amount")?.value || 0);
    if (!Number.isInteger(amount) || amount < 1 || amount > 10000){
      toast("Enter a whole number from 1 to 10,000.", {title:"Extension credits", kind:"err"}); return;
    }
    const signedAmount = amount * direction;
    const action = direction > 0 ? "add" : "remove";
    const note = $("#medhunt-credit-bulk-note")?.value.trim() || "";
    const confirmed = window.confirm(
      `${action === "add" ? "Add" : "Remove"} ${amount.toLocaleString()} credits ${action === "add" ? "to" : "from"} each of ${userIds.length} selected team members? Credits cannot go below zero.`
    );
    if (!confirmed) return;
    try {
      const result = await post(`/api/extension/medhunt/credits/team/bulk-adjust?employer_id=${encodeURIComponent(employerId)}`, {
        user_ids: userIds, amount: signedAmount, note,
      });
      const changed = (result.items || []).reduce((sum, item) => sum + Math.abs(Number(item.adjusted) || 0), 0);
      S.selectedMedhuntCreditUsers.clear();
      toast(`${action === "add" ? "Added" : "Removed"} ${changed.toLocaleString()} credits across ${(result.items || []).length} users.`, {title:"Extension credits updated"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not adjust extension credits.", {title:"Extension credits", kind:"err"}); }
  }

  async function bulkSetMedhuntExtensionCredits(employerId){
    const userIds = [...S.selectedMedhuntCreditUsers];
    if (!userIds.length){ toast("Select at least one team member.", {title:"Extension credits", kind:"err"}); return; }
    const balance = Number($("#medhunt-credit-bulk-set-amount")?.value);
    if (!Number.isInteger(balance) || balance < 0 || balance > 10000){
      toast("Enter a whole-number balance from 0 to 10,000.", {title:"Extension credits", kind:"err"}); return;
    }
    const note = $("#medhunt-credit-bulk-note")?.value.trim() || "";
    if (!window.confirm(`Set the credit balance to ${balance.toLocaleString()} for each of ${userIds.length} selected users? This replaces their current balances.`)) return;
    try {
      const result = await post(`/api/extension/medhunt/credits/team/bulk-set?employer_id=${encodeURIComponent(employerId)}`, {
        user_ids: userIds, balance, note,
      });
      const changed = (result.items || []).filter(item => Number(item.adjusted) !== 0).length;
      S.selectedMedhuntCreditUsers.clear();
      toast(`Set the balance to ${balance.toLocaleString()} for ${(result.items || []).length} users (${changed} balances changed).`, {title:"Extension credits updated"});
      await loadOrgAdmin();
    } catch(e){ toast(e.message || "Could not set extension credit balances.", {title:"Extension credits", kind:"err"}); }
  }

  async function inviteTeammate(){
    if (!S.employer) return;
    // Managers can invite plain members; only owners/admins can grant elevated roles.
    const canElevate = !!(S.teamPerms && S.teamPerms.manage_roles);
    const roleOptions = canElevate ? [
      {value:"recruiter", label:"Member — source and submit candidates"},
      {value:"manager", label:"Manager — also manage members"},
      {value:"admin", label:"Admin — also manage roles & billing"},
    ] : [{value:"recruiter", label:"Member — source and submit candidates"}];
    const teamOptions = (S.orgTeams || [])
      .filter(t => canElevate || S.managedTeamIds?.has(t.team_id))
      .map(t => ({value:t.team_id, label:t.name}));
    if (!teamOptions.length){
      toast("Create a team before inviting a teammate.", {title:"Organization teams", kind:"err"});
      return;
    }
    const v = await formDialog({
      title: "Invite a teammate",
      intro: "They'll get an email invitation to join your organisation. They don't "
           + "need a MedHunt account yet — they can create one when they accept.",
      submit: "Send invitation",
      fields: [
        {name:"email", label:"Their email", type:"email", required:true, wide:true,
         placeholder:"colleague@youragency.com"},
        {name:"team_id", label:"Team", type:"select", required:true, value:teamOptions[0].value, options:teamOptions},
        {name:"role", label:"Role", type:"select", value:"recruiter", options: roleOptions},
      ],
    });
    if (!v) return;
    try {
      await post(`/api/employers/${S.employer.employer_id}/invites`,
                 {email: v.email.trim(), role: v.role || "recruiter", team_id:v.team_id});
      toast(`Invitation sent to ${v.email.trim()}.`, {title:"Teammate invited"});
      afterTeamChange();
    } catch(e) {
      toast(e.status === 409 ? "They're already on your team."
          : (e.message || "Could not send the invitation."),
          {title:"Could not invite", kind:"err"});
    }
  }
  async function revokeInvite(inviteId){
    try { await del(`/api/employers/${S.employer.employer_id}/invites/${inviteId}`); afterTeamChange(); }
    catch(e){ toast(e.message || "That did not work.", {kind:"err"}); }
  }
  async function removeTeammate(userId){
    if (!await confirmDialog({
      title: "Remove teammate",
      body: "They lose access to this organisation's shared pools, submissions and "
          + "jobs. Their own account is not affected.",
      confirm: "Remove", danger: true})) return;
    try { await del(`/api/employers/${S.employer.employer_id}/members/${userId}`); afterTeamChange(); }
    catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
  }
  function jobStatusPill(status){
    const cls = status === "active" ? "ok" : status === "closed" ? "no" : "";
    const label = status ? status[0].toUpperCase() + status.slice(1) : "—";
    return `<span class="status-pill ${cls}">${esc(label)}</span>`;
  }

  function renderEmployerJobs(jobs){
    const box = $("#employer-jobs");
    if (!box) return;
    if (!S.employer){ box.innerHTML = ""; return; }
    // Register titles so the applicant/detail views can label themselves.
    jobs.forEach(j => S.jobsById.set(j.job_id, j));
    box.innerHTML = `<div class="an-section">
      <div class="emp-jobs-head">
        <h2>Your job orders</h2>
        <div class="emp-jobs-tools">
          <button class="btn ghost small" id="jobs-template" title="Download an Excel template to fill in"><i class="fas fa-file-arrow-down"></i>Template</button>
          <button class="btn ghost small" id="jobs-upload" title="Post many jobs at once from Excel or CSV"><i class="fas fa-file-excel"></i>Upload Excel</button>
          ${jobs.length ? `<button class="btn ghost small danger" id="jobs-delete-all" title="Delete every job order"><i class="fas fa-trash"></i>Delete all</button>` : ""}
          <input type="file" id="jobs-file" accept=".xlsx,.xls,.csv" hidden>
        </div>
      </div>${
      jobs.length
        ? `<div class="table-wrap"><table class="table">
            <thead><tr><th>Role</th><th>Type</th><th>Location</th><th>Pay</th><th title="Inbound applicants, if you post this order publicly">Applied</th><th>Status</th><th class="th-actions"></th></tr></thead>
            <tbody>${jobs.map(j => {
              const closed = j.status !== "active";
              const loc = [j.city, j.state_code].filter(Boolean).join(", ") || "—";
              const n = j.application_count || 0;
              return `<tr class="${closed ? "row-muted" : ""}">
                <td><div class="cell-name"><button class="linklike" data-jobview="${esc(j.job_id)}">${esc(j.title)}</button></div>
                    <div class="cell-sub">${esc(j.specialty || j.profession_type || "")}</div></td>
                <td><span class="badge accent">${esc(j.job_type || "-")}</span></td>
                <td>${esc(loc)}</td>
                <td>${j.pay_rate_max ? `<strong>$${Math.round(j.pay_rate_max)}/hr</strong>` : "—"}</td>
                <td><button class="btn small ghost" data-applicants="${esc(j.job_id)}" title="Inbound applicants"><i class="fas fa-users"></i>${n}</button></td>
                <td>${jobStatusPill(j.status)}</td>
                <td class="td-actions">
                  ${closed ? "" : `<button class="btn small primary" data-source="${esc(j.job_id)}" title="Source matching candidates"><i class="fas fa-bolt"></i>Source</button>`}
                  <button class="btn small" data-job-edit="${esc(j.job_id)}" title="Edit order"><i class="fas fa-pen"></i></button>
                  ${closed ? "" : `<button class="btn small" data-job-close="${esc(j.job_id)}" title="Close order"><i class="fas fa-xmark"></i></button>`}
                </td>
              </tr>`;
            }).join("")}</tbody></table></div>`
        : `<p class="muted" style="font-size:13px">No job orders yet — create one to start sourcing candidates against it.</p>`}</div>`;
    $$("#employer-jobs [data-job-edit]").forEach(b => b.onclick = () => editJob(b.dataset.jobEdit));
    $$("#employer-jobs [data-job-close]").forEach(b => b.onclick = () => closeJob(b.dataset.jobClose));
    const jt = $("#jobs-template");
    if (jt) jt.onclick = downloadJobTemplate;
    const ju = $("#jobs-upload"), jf = $("#jobs-file");
    if (ju && jf){
      ju.onclick = () => jf.click();
      jf.onchange = () => { if (jf.files[0]) bulkUploadJobs(jf.files[0]); jf.value = ""; };
    }
    const jda = $("#jobs-delete-all");
    if (jda) jda.onclick = deleteAllJobs;
  }

  async function downloadJobTemplate(){
    try {
      const res = await fetch("/api/jobs/template", {headers:{Authorization:"Bearer " + token()}, cache:"no-store"});
      if (!res.ok) throw new Error("Could not generate the template");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = "medhunt-jobs-template.xlsx";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch(e){ toast(e.message || "Download failed.", {title:"Template", kind:"err"}); }
  }

  async function bulkUploadJobs(file){
    if (!file || !S.employer) return;
    const fd = new FormData();
    fd.append("file", file);
    toast(`Reading ${file.name}…`, {title:"Bulk upload"});
    try {
      const r = await api("POST", `/api/jobs/bulk?employer_id=${S.employer.employer_id}`, fd);
      let msg = `${r.created} job order${r.created === 1 ? "" : "s"} created`;
      if (r.skipped) msg += ` · ${r.skipped} blank row${r.skipped === 1 ? "" : "s"} skipped`;
      if (r.failed) msg += ` · ${r.failed} with errors`;
      toast(msg, {title:"Bulk upload", kind: r.failed ? "err" : "ok"});
      loadEmployer();
      if (r.errors && r.errors.length)
        infoDialog("Some rows couldn't be imported",
          [["Created", r.created], ["Skipped", r.skipped], ["Errors", r.failed],
           ...r.errors.map((e, i) => [`Problem ${i + 1}`, e])]);
    } catch(e){
      toast(e.message || "Upload failed.", {title:"Bulk upload", kind:"err"});
    }
  }

  async function deleteAllJobs(){
    if (!S.employer) return;
    const ok = await confirmDialog({
      title: "Delete all job orders?",
      body: "This permanently deletes every job order for " + (S.employer.org_name || "your organization")
          + ", along with their applications and saved-job records. This cannot be undone.",
      confirm: "Delete everything", danger: true,
    });
    if (!ok) return;
    try {
      const r = await del(`/api/jobs/all?employer_id=${S.employer.employer_id}`);
      toast(`Deleted ${r.deleted} job order${r.deleted === 1 ? "" : "s"}.`, {title:"Job orders cleared"});
      loadEmployer();
    } catch(e){
      toast(e.message || "Could not delete the jobs.", {title:"Delete failed", kind:"err"});
    }
  }
  async function createOrg(){
    const v = await formDialog({
      title: "Create your organization",
      intro: "Job orders are posted under your organization, and it is what groups your team.",
      submit: "Create",
      fields: [{name:"org_name", label:"Organization name", required:true, wide:true,
                placeholder:"Radixsol Staffing"}],
    });
    if (!v) return;
    try {
      await post("/api/employers", {org_name: v.org_name});
      toast("You can post jobs now.", {title:"Organization created"});
      loadEmployer();
    } catch(e) { toast(e.message, {title:"Could not create", kind:"err"}); }
  }
  async function editOrg(emp){
    if (!emp || !emp.employer_id) return;
    const v = await formDialog({
      title: "Edit your organization",
      submit: "Save changes",
      fields: [
        {name:"org_name", label:"Organization name", required:true, wide:true, value:emp.org_name || ""},
        {name:"org_type", label:"Type", value:emp.org_type || "", placeholder:"Staffing agency, Hospital…"},
        {name:"city", label:"City", value:emp.city || ""},
        {name:"state_code", label:"State", value:emp.state_code || "", max:2},
        {name:"website_url", label:"Website", wide:true, value:emp.website_url || "", placeholder:"https://…"},
        {name:"quick_sourcer_per_user_limit", label:"Organization default Quick Sourcer limit", type:"number", min:1, max:80,
         value:emp.quick_sourcer_per_user_limit || 10, hint:"Used for members without an individual limit override."},
        {name:"description", label:"About", type:"textarea", wide:true, value:emp.description || "",
         placeholder:"What your organization does, and the roles you staff."},
      ],
    });
    if (!v) return;
    try {
      await patch(`/api/employers/${emp.employer_id}`, {
        org_name: v.org_name,
        org_type: v.org_type || null,
        city: v.city || null,
        state_code: v.state_code ? v.state_code.toUpperCase() : null,
        website_url: v.website_url || null,
        quick_sourcer_per_user_limit: Number(v.quick_sourcer_per_user_limit || 10),
        description: v.description || null,
      });
      toast("Your organization is updated.", {title:"Saved"});
      loadEmployer();
      const oa = $("#page-orgadmin");
      if (oa && oa.classList.contains("active")) loadOrgAdmin();
    } catch(e) { toast(e.message, {title:"Could not save", kind:"err"}); }
  }
  const JOB_TYPE_OPTIONS = [["travel","Travel"],["staff","Staff"],["per_diem","Per diem"],["contract","Contract"]];
  const SHIFT_OPTIONS = [["","Any shift"],["Day","Day"],["Night","Night"],["Evening","Evening"],["Rotating","Rotating"],["Weekend","Weekend"]];

  // One field set drives both posting and editing. A role with a licence,
  // specialty and description scores and reads far better than a bare title —
  // the licence and specialty are what the matching engine ranks on, and the
  // description is what a candidate reads before applying.
  function jobFields(j = {}){
    return [
      {name:"title", label:"Job title", required:true, wide:true,
       value:j.title || "", placeholder:"ICU Registered Nurse"},
      {name:"profession_type", label:"Licence required", value:j.profession_type || "", placeholder:"RN"},
      {name:"specialty", label:"Specialty", value:j.specialty || "", placeholder:"ICU"},
      {name:"city", label:"City", value:j.city || "", placeholder:"Austin"},
      {name:"state_code", label:"State", value:j.state_code || "", placeholder:"TX", max:2},
      {name:"pay_rate_min", label:"Pay from ($/hr)", type:"number", step:"1", value:j.pay_rate_min ?? ""},
      {name:"pay_rate_max", label:"Pay to ($/hr)", type:"number", step:"1", value:j.pay_rate_max ?? ""},
      {name:"job_type", label:"Type", type:"select", options:JOB_TYPE_OPTIONS, value:j.job_type || "travel"},
      {name:"shift_type", label:"Shift", type:"select", options:SHIFT_OPTIONS, value:j.shift_type || ""},
      {name:"description", label:"Description", type:"textarea", wide:true, value:j.description || "",
       placeholder:"The unit, the schedule, the caseload, and what you're looking for."},
      {name:"is_urgent", label:"Mark as urgent", type:"checkbox", value:!!j.is_urgent},
    ];
  }
  function jobBody(v){
    const lo = parseFloat(v.pay_rate_min), hi = parseFloat(v.pay_rate_max);
    return {
      title: v.title,
      job_type: v.job_type || "travel",
      pay_unit: "hourly",
      is_urgent: !!v.is_urgent,
      profession_type: v.profession_type ? v.profession_type.toUpperCase() : null,
      specialty: v.specialty || null,
      city: v.city || null,
      state_code: v.state_code ? v.state_code.toUpperCase() : null,
      shift_type: v.shift_type || null,
      description: v.description || null,
      pay_rate_min: isNaN(lo) ? (isNaN(hi) ? null : hi) : lo,
      pay_rate_max: isNaN(hi) ? (isNaN(lo) ? null : lo) : hi,
    };
  }

  async function postJob(){
    if (!S.employer) return toast("Create an organization first.", {kind:"err"});
    const v = await formDialog({title:"New job order", submit:"Create order", fields: jobFields()});
    if (!v) return;
    try {
      await post(`/api/jobs?employer_id=${encodeURIComponent(S.employer.employer_id)}`, jobBody(v));
      toast(`"${v.title}" is open — source candidates against it now.`, {title:"Job order created"});
      loadEmployer();
      loadJobs();
    } catch(e) { toast(e.message, {title:"Could not post job", kind:"err"}); }
  }

  async function editJob(jobId){
    let job;
    try { job = await get(`/api/jobs/${jobId}`); }
    catch(e) { return toast(e.message || "Could not load the role.", {kind:"err"}); }
    const v = await formDialog({title:"Edit job order", submit:"Save changes", fields: jobFields(job)});
    if (!v) return;
    try {
      await patch(`/api/jobs/${jobId}`, jobBody(v));
      toast("Your changes are live.", {title:"Order updated"});
      loadEmployer();
      loadJobs();
    } catch(e) { toast(e.message, {title:"Could not update order", kind:"err"}); }
  }

  async function closeJob(jobId){
    const job = S.jobsById.get(jobId);
    if (!await confirmDialog({
      title: "Close this job order",
      body: `"${(job && job.title) || "This order"}" will stop appearing for sourcing and stop `
          + "accepting applications. Anyone you've already sourced or received stays with you.",
      confirm: "Close order", danger: true})) return;
    try {
      await del(`/api/jobs/${jobId}`);
      toast("The order is closed.", {title:"Order closed"});
      loadEmployer();
      loadJobs();
    } catch(e) { toast(e.message || "That did not work.", {title:"Could not close order", kind:"err"}); }
  }

  // Full role detail — what a candidate reads before applying, and what a
  // recruiter opens to check a posting. Rows across the app link here.
  async function openJobDetail(jobId){
    $("#modal-root").innerHTML = `<div class="modal"><div class="modal-card job-detail-card">
      <div class="dlg-body">${loading("Loading role…")}</div></div></div>`;
    let job;
    try { job = await get(`/api/jobs/${jobId}`); }
    catch(e) { $("#modal-root").innerHTML = ""; return toast(e.message || "Could not load the role.", {kind:"err"}); }
    S.jobsById.set(jobId, job);
    const rec = isRecruiter();
    const loc = [job.city, job.state_code].filter(Boolean).join(", ") || "Location flexible";
    const pay = job.pay_rate_max
      ? (job.pay_rate_min && job.pay_rate_min !== job.pay_rate_max
          ? `$${Math.round(job.pay_rate_min)}–$${Math.round(job.pay_rate_max)}/hr`
          : `$${Math.round(job.pay_rate_max)}/hr`)
      : "Pay not listed";
    const facts = [
      ["Type", job.job_type], ["Shift", job.shift_type], ["Specialty", job.specialty],
      ["Licence", job.profession_type], ["Location", loc], ["Pay", pay],
    ].filter(([, val]) => val);
    const reqs = job.requirements && typeof job.requirements === "object"
      ? Object.entries(job.requirements) : [];
    $("#modal-root").innerHTML = `
      <div class="modal"><div class="modal-card job-detail-card">
        <div class="modal-head">
          <div><strong>${esc(job.title)}</strong>${job.is_urgent ? ` <span class="badge coral">Urgent</span>` : ""}
            <div class="muted small">${esc(loc)}</div></div>
          <button class="icon-btn" data-dlg-x><i class="fas fa-xmark"></i></button>
        </div>
        <div class="dlg-body">
          <div class="job-detail-facts">${facts.map(([k, val]) =>
            `<div><span class="muted">${esc(k)}</span><strong>${esc(val)}</strong></div>`).join("")}</div>
          <div id="jd-pay"></div>
          ${job.description
            ? `<div class="job-detail-desc"><h4>About this role</h4><p>${esc(job.description)}</p></div>`
            : `<p class="muted">No description was added for this role.</p>`}
          ${(job.benefits && job.benefits.length)
            ? `<div class="job-detail-desc"><h4>Benefits</h4><ul>${job.benefits.map(b => `<li>${esc(b)}</li>`).join("")}</ul></div>` : ""}
          ${reqs.length
            ? `<div class="job-detail-desc"><h4>Requirements</h4><ul>${reqs.map(([k, val]) => `<li>${esc(k)}: ${esc(val)}</li>`).join("")}</ul></div>` : ""}
        </div>
        <div class="dlg-foot"><span class="spacer"></span>
          <button type="button" class="btn ghost" data-dlg-x>Close</button>
          ${rec
            ? `<button type="button" class="btn primary" id="jd-source"><i class="fas fa-bolt"></i>Source candidates</button>`
            : `<button type="button" class="btn" id="jd-save"><i class="far fa-bookmark"></i>Save</button>
               <button type="button" class="btn" id="jd-message"><i class="fas fa-comment-dots"></i>Message recruiter</button>
               <button type="button" class="btn primary" id="jd-apply">Apply</button>`}
        </div>
      </div></div>`;
    $$("#modal-root [data-dlg-x]").forEach(b => b.onclick = () => { $("#modal-root").innerHTML = ""; });
    $("#modal-root .modal").addEventListener("click", e => {
      if (e.target.classList.contains("modal")) $("#modal-root").innerHTML = "";
    });
    const src = $("#jd-source");
    if (src) src.onclick = () => { $("#modal-root").innerHTML = ""; sourceForJob(jobId); };
    const ap = $("#jd-apply");
    if (ap) ap.onclick = () => { $("#modal-root").innerHTML = ""; applyJob(jobId); };
    const jmsg = $("#jd-message");
    if (jmsg) jmsg.onclick = () => { $("#modal-root").innerHTML = ""; messageAboutJob(jobId); };
    const sv = $("#jd-save");
    if (sv) sv.onclick = async () => {
      try { await post(`/api/jobs/${jobId}/save`, {}); toast("Saved to your list.", {title:"Job saved"}); loadDashboard(); }
      catch(e) { toast(e.message || "Could not save.", {kind:"err"}); }
    };
    loadJobPayEstimate(jobId);
  }
  async function loadJobPayEstimate(jobId){
    const box = $("#jd-pay");
    if (!box) return;
    try {
      const p = await get(`/api/jobs/${jobId}/pay-estimate`);
      if (!p || !p.available){ box.innerHTML = ""; return; }
      const ot = p.overtime || {};
      const caNote = ot.mode === "california"
        ? `<div class="jd-pay-ca"><i class="fas fa-scale-balanced"></i>Includes California daily overtime — ${ot.straight_hours}h regular + ${ot.ot_hours}h at 1.5×${ot.dt_hours ? ` + ${ot.dt_hours}h at 2×` : ""}.</div>`
        : "";
      box.innerHTML = `<div class="jd-pay-card">
        <div class="jd-pay-head"><i class="fas fa-money-bill-trend-up"></i>Estimated take-home
          <span class="jd-pay-src ${p.gsa_live ? "live" : ""}">${p.gsa_live ? "Live GSA rate" : "GSA estimate"}</span></div>
        <div class="jd-pay-big">${payMoney(p.weekly_net)}<small>/week net</small></div>
        <div class="jd-pay-rows">
          <span>Weekly gross</span><b>${payMoney(p.weekly_total)}</b>
          <span>of which tax-free per-diem</span><b>${payMoney(p.weekly_tax_free)}</b>
          <span>Taxable pay</span><b>${payMoney(p.weekly_taxable_gross)}</b>
        </div>
        ${caNote}
        <div class="jd-pay-foot">Estimate for ${p.hours_per_week}h/wk at $${p.hourly}/hr in ${esc([p.city,p.state_code].filter(Boolean).join(", "))}. Tax-free stipend needs a qualifying tax home. Not tax advice.</div>
      </div>`;
    } catch(e){ box.innerHTML = ""; }
  }

  async function messageAboutJob(jobId){
    const v = await formDialog({
      title: "Message the recruiter",
      intro: "Ask a question about this role. This starts a conversation with the "
           + "recruiter who posted it.",
      submit: "Send",
      fields: [{name:"body", label:"Your message", type:"textarea", required:true, wide:true,
                placeholder:"Hi — I'm interested in this role and wanted to ask…"}],
    });
    if (!v) return;
    try {
      const thread = await post("/api/messages/threads", {job_id: jobId, body: v.body});
      showPage("messages");
      setTimeout(() => openThread(thread.thread_id), 400);
    } catch(e){ toast(e.message || "Could not message the recruiter.", {kind:"err", ms:6500}); }
  }
  async function applyJob(id){
    // A candidate applies with their profile + resume, so make sure they exist
    // and let them add a note — applying used to fire silently with nothing.
    if (!S.profile){
      toast("Add your details before applying to roles.", {title:"Complete your profile", kind:"err"});
      return showPage("profile");
    }
    const job = (S.jobsById && S.jobsById.get(id)) || null;
    const hasResume = !!S.profile.resume_url;
    const v = await formDialog({
      title: job ? `Apply — ${job.title}` : "Apply to this role",
      intro: hasResume
        ? "Your profile and resume on file are sent with this application. Add a note if you'd like."
        : "Your profile is sent with this application. Upload a resume first (Resume tab) so the employer sees your full background.",
      submit: "Submit application",
      fields: [
        {name:"cover_letter", label:"Message to the employer", type:"textarea", wide:true,
         placeholder:"Why you're a strong fit for this role (optional)"},
      ],
    });
    if (!v) return;
    try {
      await post(`/api/jobs/${id}/apply`, {cover_letter: v.cover_letter || null});
      toast("The employer has your application — track it under My Applications.",
            {title:"Application submitted"});
      loadDashboard();
      if ($("#page-applications").classList.contains("active")) loadApplications();
    } catch(e) {
      toast(e.status === 409 ? "You already applied to this job." : (e.message || "That did not work."),
            {kind:"err"});
    }
  }
  async function uploadResume(file){
    const fd = new FormData(); fd.append("file", file);
    try {
      const res = await fetch("/api/uploads/resume", {method:"POST", headers:{Authorization:"Bearer " + token()}, body:fd});
      if (!res.ok) throw new Error(await res.text());
      const out = await res.json();
      await loadMe();
      // The upload also parses the resume and fills blank profile fields. Say
      // which ones, so the person can see the work it saved them.
      const filled = Object.keys(out.contact_updated || {});
      $("#resume-drop span").textContent = filled.length
        ? `Uploaded — filled in ${filled.join(", ").replace(/_/g, " ")} from your resume.`
        : "Resume uploaded.";
      if ($("#page-profile").classList.contains("active")) loadProfile();
    } catch(e) { toast(e.message || "The file could not be uploaded.",
                       {title:"Upload failed", kind:"err"}); }
  }
  function renderResume(r, options = {}){
    const sec = r.sections || {};
    const ini = (r.name || "?").split(/\s+/).map(w => w[0] || "").join("").slice(0, 2).toUpperCase();
    const lines = arr => (arr && arr.length) ? `<div class="rz-lines">${arr.map(x => `<p>${esc(x)}</p>`).join("")}</div>` : `<div class="rz-empty">Not listed on this resume.</div>`;
    const fact = (label, val) => val ? `<div class="rz-fact"><span>${label}</span><b>${esc(val)}</b></div>` : "";
    // Enriched, structured data (no identity in it — safe even when name withheld).
    const avail = r.available_date ? new Date(r.available_date).toLocaleDateString(undefined,{month:"short",year:"numeric"}) : "";
    const licBlock = (r.licenses && r.licenses.length) ? `<h5>Verified licenses</h5>
      <div class="rz-lic">${r.licenses.map(l => `<span class="rz-lic-chip${l.compact ? " compact" : ""}">${esc(l.type)}<b>${esc(l.state)}</b>${l.compact ? `<i class="fas fa-shield-halved" title="Compact / multistate license"></i>` : ""}${l.expiry ? `<em>exp ${esc(l.expiry.slice(0,7))}</em>` : ""}</span>`).join("")}</div>
      ${r.has_compact ? `<p class="rz-compact-note"><i class="fas fa-shield-halved"></i>Holds a compact / multistate license — eligible to practice in ~40 states.</p>` : ""}` : "";
    const workStruct = (r.work_history && r.work_history.length) ? `<div class="rz-jobs">${r.work_history.map(w => `
      <div class="rz-job"><div class="rz-job-top"><b>${esc(w.title || "Role")}</b>${w.type ? `<span class="rz-job-type">${esc(w.type)}</span>` : ""}</div>
        <div class="rz-job-sub">${esc([w.employer, w.specialty, w.location].filter(Boolean).join("  ·  "))}</div>
        ${(w.start || w.end) ? `<div class="rz-job-dates">${esc(w.start || "?")} – ${esc(w.end || "present")}</div>` : ""}</div>`).join("")}</div>` : "";
    const eduStruct = (r.education && r.education.length) ? `<div class="rz-edu">${r.education.map(e => `<div class="rz-edu-item"><b>${esc([e.degree, e.field].filter(Boolean).join(", ") || e.institution || "—")}</b>${(e.institution || e.year) ? `<span>${esc([e.institution, e.year].filter(Boolean).join("  ·  "))}</span>` : ""}</div>`).join("")}</div>` : "";
    const overview = `
      <div class="rz-facts">
        ${fact("Focus", r.role)}
        ${fact("Location", r.location)}
        ${fact("License / title", r.credential)}
        ${r.years_experience ? fact("Experience", r.years_experience + " yrs") : ""}
        ${(r.licensed_states && r.licensed_states.length) ? fact("Licensed in", r.licensed_states.join(", ")) : ""}
        ${fact("Work authorization", r.work_authorization)}
        ${avail ? fact("Available", avail) : ""}
        ${fact("Board certification", r.board)}
      </div>
      ${licBlock}
      ${sec["Professional Summary"] ? `<h5>Summary</h5>${lines(sec["Professional Summary"])}` : ""}`;
    const skillsSec = `
      ${(r.skills && r.skills.length) ? `<h5>Skill map</h5><div class="rz-chips">${r.skills.map(s => `<span class="rz-chip">${esc(s)}</span>`).join("")}</div>` : ""}
      ${sec["Skills"] ? `<h5>Skills</h5>${lines(sec["Skills"])}` : ""}
      ${sec["Languages"] ? `<h5>Languages</h5>${lines(sec["Languages"])}` : ""}
      ${(!(r.skills || []).length && !sec["Skills"] && !sec["Languages"]) ? `<div class="rz-empty">Not listed on this resume.</div>` : ""}`;
    const certsSec = `
      ${sec["Certifications & Licensure"] ? `<h5>Certifications & Licensure</h5>${lines(sec["Certifications & Licensure"])}` : ""}
      ${sec["Professional Memberships"] ? `<h5>Memberships</h5>${lines(sec["Professional Memberships"])}` : ""}
      ${(!sec["Certifications & Licensure"] && !sec["Professional Memberships"]) ? `<div class="rz-empty">Not listed on this resume.</div>` : ""}`;
    // The whole resume renders as one scrolling document; the nav jumps to a section.
    // Prefer the structured (enriched) work history / education; fall back to the
    // resume text sections when enrichment hasn't reached this candidate yet.
    const expSec = workStruct
      ? workStruct + (sec["Experience"] ? `<h5>From resume</h5>${lines(sec["Experience"])}` : "")
      : lines(sec["Experience"]);
    const eduSec = eduStruct
      ? eduStruct + (sec["Education & Training"] ? `<h5>From resume</h5>${lines(sec["Education & Training"])}` : "")
      : lines(sec["Education & Training"]);
    const sections = [
      ["overview", "Overview", overview],
      ["experience", "Experience", expSec],
      ["education", "Education", eduSec],
      ["skills", "Skills", skillsSec],
      ["certifications", "Certifications", certsSec],
    ];
    return `<div class="rz">
      <div class="rz-head">
        <div class="rz-avatar">${esc(ini)}</div>
        <div class="rz-id"><div class="rz-name">${esc(r.name)}${r.npi_number ? `<span class="provider-npi">NPI ${esc(r.npi_number)}</span>` : ""}${r.withheld ? `<i class="fas fa-lock name-lock" title="Reveal contact to see the full name"></i>` : ""}</div>
          <div class="rz-sub">${esc([r.role, r.location].filter(Boolean).join("  ·  ")) || "Healthcare provider"}</div></div>
        ${r.can_download
          ? `<button class="btn small rz-download" data-download-resume="${esc(r.download_url)}" data-resume-name="${esc(r.name || "resume")}" title="Download the original resume file"><i class="fas fa-download"></i>Download</button>`
          : (r.has_resume_file
              ? `<span class="rz-download-hint" title="Reveal this contact to download the resume file"><i class="fas fa-lock"></i>Reveal to download</span>`
              : "")}
        <span class="rz-lock"><i class="fas fa-${r.withheld ? "user-secret" : "lock"}"></i> ${r.withheld ? "Name withheld" : "View only"}</span>
      </div>
      ${options.showAi === false ? "" : `<div class="rz-ai" id="rz-ai-summary">
        <div class="rz-ai-head"><i class="fas fa-wand-magic-sparkles"></i>AI Summary</div>
        <div class="rz-ai-body"><span class="copilot-dots"><i></i><i></i><i></i></span> Generating a recruiter briefing…</div>
      </div>`}
      <div class="rz-tabs">${sections.map((t, i) => `<button class="rz-tab${i === 0 ? " active" : ""}" data-rz="${t[0]}">${t[1]}</button>`).join("")}</div>
      <div class="rz-doc">
        ${sections.map(t => `<section class="rz-sec" id="rz-${t[0]}"><h4>${t[1]}</h4>${t[2]}</section>`).join("")}
      </div>
    </div>`;
  }
  // Nav jumps to a section, and the highlight follows the section you scroll to.
  function wireResumeNav(){
    const scroller = $("#modal-root .modal-body");
    const tabs = $$("#modal-root .rz-tab");
    const sections = tabs.map(t => document.getElementById("rz-" + t.dataset.rz)).filter(Boolean);
    if (!scroller || !sections.length) return;
    const activate = id => tabs.forEach(t => t.classList.toggle("active", t.dataset.rz === id));
    tabs.forEach(t => t.onclick = () => {
      const target = document.getElementById("rz-" + t.dataset.rz);
      if (!target) return;
      activate(t.dataset.rz);
      target.scrollIntoView({behavior:"smooth", block:"start"});
    });
    let queued = false;
    scroller.addEventListener("scroll", () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        // At the end of the scroll the trailing sections are all on screen at once
        // and never cross the line below, so pin the highlight to the last one.
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
          activate(sections[sections.length - 1].id.replace(/^rz-/, ""));
          return;
        }
        // Otherwise: whichever section has passed just under the sticky nav.
        const line = scroller.getBoundingClientRect().top + 72;
        let current = sections[0];
        sections.forEach(s => { if (s.getBoundingClientRect().top <= line) current = s; });
        activate(current.id.replace(/^rz-/, ""));
      });
    }, {passive:true});
  }
  async function viewResume(id){
    $("#modal-root").innerHTML = `<div class="modal"><div class="modal-card resume-modal"><div class="modal-head"><strong>Resume</strong><button class="icon-btn" data-close-modal><i class="fas fa-xmark"></i></button></div><div class="modal-body">${loading("Loading resume...")}</div></div></div>`;
    try {
      // The server already withholds the name (and scrubs it from the body)
      // when the profile hasn't been released — `withheld` just tells the UI.
      const r = await get(`/api/profiles/${id}/resume`);
      $("#modal-root .modal-head strong").textContent = r.name ? `${r.name} — Resume` : "Resume";
      $("#modal-root .modal-body").innerHTML = renderResume(r);
      wireResumeNav();
      loadResumeSummary(id);
    } catch(e) { $("#modal-root .modal-body").innerHTML = `<div style="padding:24px">${esc(e.message || "Could not load resume.")}</div>`; }
  }
  // Download the original resume file. The endpoint requires a bearer token and
  // re-checks that the contact was revealed, so we fetch it (not a plain link),
  // then hand the browser a blob to save — works for both local and S3 storage.
  async function downloadResume(url, name, btn){
    if (!url) return;
    const original = btn ? btn.innerHTML : "";
    if (btn){ btn.disabled = true; btn.innerHTML = '<span class="spinner sm"></span>Downloading…'; }
    try {
      const res = await fetch(url, {headers:{Authorization:"Bearer " + token()}});
      if (!res.ok){
        let msg = "Could not download the resume.";
        try { const j = await res.json(); if (j && j.detail) msg = j.detail; } catch(_){}
        throw new Error(msg);
      }
      const blob = await res.blob();
      const cd = res.headers.get("Content-Disposition") || "";
      const m = /filename="?([^";]+)"?/i.exec(cd);
      const fallback = (name || "resume").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      const fname = m ? m[1] : `${fallback || "Provider"}_Resume.pdf`;
      const obj = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = obj; a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(obj), 1500);
    } catch(e){
      toast(e.message || "Could not download the resume.", {title:"Download failed", kind:"err"});
    } finally {
      if (btn){ btn.disabled = false; btn.innerHTML = original; }
    }
  }
  // Lazily generate the AI briefing so the resume renders instantly and the
  // summary streams into its card a moment later.
  async function loadResumeSummary(id){
    const card = $("#rz-ai-summary"); if (!card) return;
    const body = card.querySelector(".rz-ai-body");
    try {
      const s = await get(`/api/profiles/${id}/summary`);
      if (s && s.summary){
        body.innerHTML = `<p class="rz-ai-text">${esc(s.summary)}</p>`
          + ((s.highlights && s.highlights.length)
              ? `<div class="rz-ai-chips">${s.highlights.map(h => `<span class="rz-ai-chip">${esc(h)}</span>`).join("")}</div>`
              : "");
      } else {
        card.remove();   // not enriched yet, or AI unavailable — hide the card
      }
    } catch(e) { card.remove(); }
  }
  // A contact just became visible (paid reveal, or an external lookup that
  // found one). Everything holding a copy of that row has to learn about it.
  function applyRelease(id, released){
    S.releasedContacts.set(id, released);
    if (S.providerCards.has(id)) {
      S.providerCards.set(id, {...S.providerCards.get(id), ...released});
    }
    // The cached page still holds the masked row, and renderProviderPage
    // re-renders from it — merge the newly released name/contact in, or the
    // row would keep showing initials until the next fetch.
    if (S.providerLastData) {
      const items = S.providerLastData.items || [];
      const i = items.findIndex(x => x.profile_id === id);
      if (i >= 0) items[i] = {...items[i], ...released};
      renderProviderPage(S.providerLastData);
    }
    refreshAiCard(id);   // keep any AI Search result card in sync too
    if (released.credits_remaining != null) refreshCredits();
  }
  async function releaseContact(id){
    const btn = Array.from(document.querySelectorAll("[data-release]"))
      .find(el => el.dataset.release === id);
    const original = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner sm"></span>Revealing…';
    }
    try {
      const released = await post(`/api/profiles/${id}/contact-release`, {});
      applyRelease(id, released);
      return released;
    } catch(e) {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = original;
      }
      // 402 means the balance ran out — say so plainly rather than "failed".
      if (e.status === 402){
        toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"});
        refreshCredits();
      } else {
        toast(e.message || "The contact details were not released.",
              {title:"Reveal failed", kind:"err"});
      }
      return null;
    }
  }
  function setLookupButton(id, label, disabled=false){
    const btn = Array.from(document.querySelectorAll("[data-lookup]"))
      .find(el => el.dataset.lookup === id);
    if (!btn) return;
    btn.disabled = disabled;
    btn.innerHTML = `<i class="fas fa-magnifying-glass"></i>${esc(label)}`;
  }
  async function lookupContact(id){ return queueContactLookups([id]); }
  async function queueContactLookups(ids){
    if (!ids || !ids.length) return;
    ids.forEach(id => setLookupButton(id, "Queued?", true));
    try {
      const employerId = S.employer && S.employer.employer_id;
      const queuePath = "/api/profiles/contact-lookup-queue"
        + (employerId ? `?employer_id=${encodeURIComponent(employerId)}` : "");
      const queued = await post(queuePath, {profile_ids:ids});
      const jobs = queued.jobs || [];
      if (!jobs.length) throw new Error("No contact searches were queued.");
      jobs.forEach(job => setLookupButton(job.profile_id,
        job.status === "processing" ? "Searching?" : "Queued?", true));
      toast(`${jobs.length} contact search${jobs.length === 1 ? "" : "es"} added to the queue. You can keep working.`,
            {title:"Contact search queued", kind:"info", ms:10000});
      const remaining = new Set(jobs.map(j => j.job_id));
      const byJob = new Map(jobs.map(j => [j.job_id, j]));
      let found = 0, noMatch = 0, failed = 0;
      while (remaining.size){
        await new Promise(resolve => setTimeout(resolve, 2500));
        let latest;
        try {
          const qs = encodeURIComponent([...remaining].join(","));
          latest = await get(`/api/profiles/contact-lookup-queue/status?job_ids=${qs}`);
        } catch(e) {
          // Polling is safe to retry; the durable job keeps running in Neon.
          continue;
        }
        for (const job of (latest.jobs || [])){
          byJob.set(job.job_id, job);
          setLookupButton(job.profile_id,
            job.status === "processing" ? "Searching?" : "Queued?", true);
          if (job.status === "completed"){
            found++;
            applyRelease(job.profile_id, job);
            remaining.delete(job.job_id);
          } else if (job.status === "not_found"){
            noMatch++;
            setLookupButton(job.profile_id, "Try again", false);
            remaining.delete(job.job_id);
          } else if (job.status === "failed"){
            failed++;
            setLookupButton(job.profile_id, "Try again", false);
            remaining.delete(job.job_id);
          }
        }
      }
      if (jobs.length === 1){
        const job = byJob.get(jobs[0].job_id);
        if (job && job.status === "completed") {
          toast("Contact found and unlocked.", {title:"Contact found"});
        } else {
          const detail = job && job.detail;
          toast(detail || "The lookup did not find a contact. You can try again.",
                {title:job && job.status === "failed" ? "Lookup failed" : "No match found", kind:"err", ms:9000});
        }
      } else {
        toast(`${found} found ? ${noMatch} no match ? ${failed} failed. Unsuccessful searches can be retried.`,
              {title:"Contact searches finished", kind:failed ? "err" : "info", ms:12000});
      }
    } catch(e){
      ids.forEach(id => setLookupButton(id, "Try again", false));
      if (e.status === 402) refreshCredits();
      toast(e.message || "Could not queue the contact search. Try again.",
            {title:"Lookup failed", kind:"err", ms:9000});
    }
  }
  // --- AI Search (full-page natural-language candidate search) ------------
  // Each source has its own filter vocabulary and only returns a preview.
  const aiSources = [
    {key:"providers", label:"Providers", icon:"user-doctor", endpoint:"/api/provider-directory/copilot"},
    {key:"data", label:"Data", icon:"database", endpoint:"/api/data-directory/copilot"},
  ];
  function aiFilterChips(f){
    const labels = [
      f.q, f.category, f.specialty_text || f.specialty, f.state_code,
      f.zip || f.zip_code, f.radius_mi && `${f.radius_mi} mi`,
      f.resume && (f.resume === "with" ? "With résumé" : "Without résumé"),
      f.contact === "with" && "Contact available",
      f.min_experience != null && `${f.min_experience}+ years`,
      f.max_experience != null && `Up to ${f.max_experience} years`,
    ];
    return [...new Set(labels.filter(Boolean))].map(t => `<span>${esc(t)}</span>`).join("");
  }
  function aiResultsTable(key, items){
    const data = key === "data";
    if (data) items.forEach(p => S.aiDataCards.set(p.source_record_key, p));
    const rows = items.map(p => data ? renderDataRow(p, true) : aiProviderRow(p));
    return `<table class="finder-table" aria-label="${data ? "Data" : "Provider"} matches">
      <thead><tr><th>Candidate</th><th>Specialty</th><th>Location</th>
        <th>${data ? "Résumé" : "NPI status"}</th><th>Contact</th></tr></thead>
      <tbody>${rows.join("")}</tbody></table>`;
  }
  function aiProviderRow(p){
    S.providerCards.set(p.npi, p);
    const name = [p.first_name, p.middle_name, p.last_name].filter(Boolean).map(formatProviderNamePart).join(" ");
    const loc = [formatProviderNamePart(p.city), p.state_code, p.zip_code].filter(Boolean).join(", ");
    return `<tr data-row="${esc(p.npi)}">
      <td><div class="cell-user"><input type="checkbox" class="row-check" data-pick="${esc(p.npi)}" ${S.selected.has(p.npi) ? "checked" : ""} aria-label="Select ${esc(name)} in Providers">
        <span class="avatar" aria-hidden="true">${esc(initials(p.first_name,p.last_name))}</span>
        <div><div class="cell-name">${esc(name || "Name unavailable")}</div>
        <div class="cell-sub">NPI ${esc(p.npi)}</div></div></div></td>
      <td>${esc(p.specialty || "Not listed")}<div class="cell-sub">${esc([p.credential,p.taxonomy_code].filter(Boolean).join(" · "))}</div></td>
      <td>${esc(loc || "Not listed")}</td>
      <td><span class="finder-status ${p.status === "ACTIVE" ? "active" : ""}">${esc(p.status === "ACTIVE" ? "Active" : p.status || "Unknown")}</span></td>
      <td>${directoryContactCell(p)}</td></tr>`;
  }
  function refreshAiCard(id){
    const p = S.providerCards.get(id);
    if (!p) return;
    $$("#ai-thread tr[data-row]").forEach(row => {
      if (row.dataset.row === id) row.lastElementChild.innerHTML = directoryContactCell(p);
    });
  }
  function aiSourceResults(section, source, r){
    const {label, key} = source;
    const items = r.items || [], filters = r.filters || {};
    const chips = aiFilterChips(filters);
    const isData = key === "data";
    // Only link to a directory when it can reproduce every applied filter.
    const transferable = isData ? filters.min_experience == null && filters.max_experience == null
                                : !filters.specialty_text && (!filters.zip || filters.radius_mi != null);
    const notes = (r.unsupported || []).join(", ").replace("resume availability", "résumé availability");
    const warning = notes ? `${label} can’t filter by ${notes}.` : (!r.unsupported ? r.answer : "");
    section.innerHTML = `${chips ? `<div class="finder-filters"><b>Applied filters</b>${chips}</div>` : ""}
      ${warning ? `<p class="finder-warning"><i class="fas fa-circle-info" aria-hidden="true"></i>${esc(warning)}</p>` : ""}
      ${items.length ? aiResultsTable(key, items) :
        `<div class="finder-empty"><i class="fas fa-magnifying-glass" aria-hidden="true"></i>
          <h3>${chips ? `No matches in ${label}` : "Add a search detail"}</h3>
          <p>${chips ? "Try a different location or start a broader search." : "Include a profession, specialty, state or ZIP code."}</p></div>`}
      ${items.length ? `<footer><span>${r.has_next ? "Showing the first " : "Showing "}${items.length}${items.length === 1 ? " match" : " matches"}</span>
        ${r.has_next && transferable ? `<button class="finder-link">View more in ${label} <i class="fas fa-arrow-right" aria-hidden="true"></i></button>`
          : r.has_next ? "Refine your search to narrow the list." : ""}</footer>` : ""}`;
    const more = section.querySelector(".finder-link");
    if (more) more.onclick = () => {
      if (isData) copilotApplyToData(filters);
      else copilotApplyToDirectory(filters);
      window.scrollTo(0, 0);
    };
    if (isData && items.length) restoreDataLookupStatuses(items);
  }
  function aiBusy(busy){
    S.aiBusy = busy;
    $("#ai-send").disabled = busy;
    $("#ai-send span").textContent = busy ? "Searching…" : $("#page-ai").classList.contains("has-results") ? "Refine" : "Search";
  }
  async function aiSearch(message, previous = S.aiContext || {}){
    message = (message || "").trim();
    if (!message || S.aiBusy) return;
    const page = $("#page-ai"), thread = $("#ai-thread");
    const last = thread.firstElementChild;
    if (last) {
      last.open = false;
      last.querySelectorAll(".finder-retry").forEach(button => button.remove());
    }
    page.classList.add("has-results");
    const input = $("#ai-input");
    input.value = "";
    input.placeholder = "Refine these results, e.g. only in Florida";
    input.setAttribute("aria-label", "Refine your search");
    aiBusy(true);
    const turn = document.createElement("details");
    turn.open = true;
    turn.className = "finder-turn";
    turn.innerHTML = `<summary><i class="fas fa-magnifying-glass" aria-hidden="true"></i>
      <span>${esc(message)}</span><i class="fas fa-chevron-down" aria-hidden="true"></i></summary>
      <div class="finder-switch" role="group" aria-label="Result source">
        ${aiSources.map(s => `<button data-source-key="${s.key}"><i class="fas fa-${s.icon}" aria-hidden="true"></i>
          ${s.label}<span aria-live="polite">…</span></button>`).join("")}
      </div>
      ${aiSources.map(s => `<section aria-label="${s.label}" data-results="${s.key}">${loading("Searching " + s.label + "…")}</section>`).join("")}`;
    thread.prepend(turn);
    window.scrollTo(0,0);
    const choose = key => {
      turn.querySelectorAll("[data-source-key]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.sourceKey === key)));
      turn.querySelectorAll("[data-results]").forEach(el => el.hidden = el.dataset.results !== key);
    };
    const preferred = last?.querySelector('[aria-pressed="true"]')?.dataset.sourceKey;
    choose(preferred || "providers");
    let picked = !!preferred;
    turn.querySelectorAll("[data-source-key]").forEach(b => b.onclick = () => {
      picked = true;
      choose(b.dataset.sourceKey);
    });
    const context = {};
    S.aiContext = context;
    // A reset invalidates outstanding responses, including their busy state.
    const current = () => S.aiContext === context && turn.isConnected;
    const run = async source => {
      const {key, endpoint, label} = source;
      const section = turn.querySelector(`[data-results="${key}"]`);
      const badge = turn.querySelector(`[data-source-key="${key}"] span`);
      if (previous[key] === null){
        context[key] = null;
        badge.textContent = "Skipped";
        section.innerHTML = '<p class="finder-warning">The previous search failed here. Start a new search to include this source.</p>';
        return;
      }
      try {
        const r = await post(endpoint, {message, context:previous[key] || {}});
        if (!current()) return;
        aiSourceResults(section, source, r);
        context[key] = r.filters || {};
        const count = r.items?.length || 0;
        badge.textContent = String(count) + (r.has_next ? "+" : "");
        if (!picked && count) { choose(key); picked = true; }
      } catch(e) {
        if (!current()) return;
        context[key] = null;
        badge.textContent = "Unavailable";
        section.innerHTML = `<div class="finder-empty" role="alert"><h3>${label} unavailable</h3>
          ${e.status === 403 ? "A recruiter account is required." :
            '<p>We couldn’t complete this search.</p><button class="finder-link finder-retry" disabled>Try again</button>'}</div>`;
        const retry = section.querySelector(".finder-retry");
        if (retry) retry.onclick = async () => {
          if (S.aiBusy || !current()) return;
          aiBusy(true);
          badge.textContent = "…";
          section.innerHTML = loading("Searching " + label + "…");
          await run(source);
          if (current()) finish();
        };
      }
    };
    const finish = () => {
      aiBusy(false);
      if (!picked && context.providers === null && context.data) choose("data");
      turn.querySelectorAll(".finder-retry").forEach(b => b.disabled = false);
      if (aiSources.every(s => context[s.key] === null)){
        input.placeholder = "Start another search";
        $("#ai-send span").textContent = "Search";
      }
    };
    await Promise.all(aiSources.map(run));
    if (current()) finish();
  }
  function aiNewSearch(){
    S.aiContext = null;
    S.aiDataCards.clear();
    $("#ai-thread").replaceChildren();
    $("#page-ai").classList.remove("has-results");
    aiBusy(false);
    const input = $("#ai-input");
    input.value = "";
    input.placeholder = "Try ICU nurses in Texas with 5+ years of experience";
    input.setAttribute("aria-label", "Describe the candidates you want to find");
    input.focus({preventScroll:true});
    window.scrollTo(0,0);
  }
  function wireAi(){
    const form = $("#ai-form"), input = $("#ai-input");
    $("#ai-lines").innerHTML = Array.from({length:18}, (_, i) =>
      `<path opacity="${.18 + .02*i}" d="M0 48 C90 ${120-i*7} 122 ${-40+i*10} 210 48 S330 ${-16+i*8} 420 48"/>`
    ).join("");
    form.onsubmit = e => {
      e.preventDefault();
      if (!input.value.trim()) return input.focus();
      if (S.aiContext && aiSources.every(s => S.aiContext[s.key] === null)) return aiSearch(input.value, {});
      aiSearch(input.value);
    };
    input.onkeydown = e => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing){
        e.preventDefault();
        if (!S.aiBusy) form.requestSubmit();
      }
    };
    $$("#ai-suggestions button").forEach(b => b.onclick = () => aiSearch(b.textContent));
    $("#ai-new").onclick = aiNewSearch;
    $("#ai-home").onclick = () => showPage("dashboard");
    const fab = $("#copilot-fab");
    if (fab) fab.onclick = () => showPage("ai");
  }

  // ---- Job AI: natural-language job search for job seekers -----------------
  function jaiPay(j){
    if (!j.pay_rate_max) return "";
    const unit = j.pay_unit === "hourly" ? "/hr" : (j.pay_unit === "weekly" ? "/wk" : "");
    const lo = j.pay_rate_min, hi = j.pay_rate_max;
    return (lo && Math.round(lo) !== Math.round(hi))
      ? `$${Math.round(lo)}–$${Math.round(hi)}${unit}`
      : `$${Math.round(hi)}${unit}`;
  }
  function jaiJobCard(j){
    const loc = [j.city, j.state_code].filter(Boolean).join(", ") || "Flexible";
    const type = (j.job_type || "").replace("_", " ");
    const seats = (j.openings || 1) > 1 ? ` · ${j.openings} openings` : "";
    const sub = [j.specialty || j.profession_type, loc, type].filter(Boolean).join(" · ");
    const pay = jaiPay(j);
    return `<div class="jai-job">
      <div class="jai-job-main">
        <div class="jai-job-title">${esc(j.title)}</div>
        <div class="jai-job-meta">${esc(sub)}${esc(seats)}</div>
      </div>
      ${pay ? `<div class="jai-job-pay">${esc(pay)}</div>` : ""}
      <button class="btn small primary" data-jobview="${esc(j.job_id)}"><i class="fas fa-arrow-right"></i>View</button>
    </div>`;
  }
  async function jobAiSearch(message){
    message = (message || "").trim();
    if (!message || S.jaiBusy) return;
    const fresh = !$("#page-jobai").classList.contains("has-results")
               || !$("#jai-thread").children.length;
    if (fresh) S.jaiContext = null;
    S.jaiBusy = true;
    $("#page-jobai").classList.add("has-results");
    $("#jai-input").value = "";
    const thread = $("#jai-thread");
    const turn = document.createElement("div");
    turn.className = "ai-turn";
    turn.innerHTML = `<div class="ai-q">${esc(message)}</div>
      <div class="ai-answer"><i class="fas fa-wand-magic-sparkles ai-spark"></i>
        <div class="ai-answer-body">Searching<span class="copilot-dots"><i></i><i></i><i></i></span></div></div>`;
    thread.appendChild(turn);
    turn.scrollIntoView({behavior:"smooth", block:"start"});
    const body = turn.querySelector(".ai-answer-body");
    try {
      const r = await post("/api/jobs/copilot", {message, context: S.jaiContext || null});
      S.jaiContext = r.filters || {};
      $("#jai-input").placeholder = "Refine — e.g. only nights, under $2,600, or add California";
      body.textContent = r.answer || "Here's what I found.";
      const items = r.items || [];
      items.forEach(j => S.jobsById.set(j.job_id, j));
      if (items.length){
        const results = document.createElement("div");
        results.className = "jai-results";
        results.innerHTML = items.map(jaiJobCard).join("");
        turn.appendChild(results);
        if ((r.total || 0) > items.length){
          const more = document.createElement("button");
          more.className = "ai-viewall";
          more.innerHTML = `<i class="fas fa-list"></i>See all ${r.total.toLocaleString()} in Find Jobs`;
          more.onclick = () => showPage("jobs");
          turn.appendChild(more);
        }
      }
    } catch(e) {
      body.textContent = "Sorry — I couldn't complete that search. Please try again.";
    } finally {
      S.jaiBusy = false;
      $("#jai-input").focus();
    }
  }
  function jobAiNew(){
    S.jaiContext = null;
    $("#jai-thread").innerHTML = "";
    $("#page-jobai").classList.remove("has-results");
    $("#jai-input").value = "";
    $("#jai-input").focus();
  }
  function wireJobAi(){
    const form = $("#jai-form");
    if (!form) return;
    form.addEventListener("submit", e => { e.preventDefault(); jobAiSearch($("#jai-input").value); });
    $$("#jai-suggestions .ai-chip").forEach(c => c.onclick = () => jobAiSearch(c.textContent));
    $("#jai-new").onclick = jobAiNew;
  }

  // Push the AI-understood filters onto the real Providers directory, so results
  // render in the main table (full pagination + filter chips), not just cards.
  function applyCopilotFilters(f){
    f = f || {};
    S.provider = {
      q: f.q || "", specialty: f.specialty || "", zip: f.zip || "", radius_mi: f.radius_mi != null ? String(f.radius_mi) : "25",
      state_code: f.state_code || ""
    };
  }
  function syncProviderControls(){
    const s = S.provider, set = (sel, v) => { const el = $(sel); if (el) el.value = v || ""; };
    set("#provider-q", s.q);
    setProviderOption("#provider-state", s.state_code);
    setProviderOption("#provider-specialty", s.specialty);
    set("#provider-zip", s.zip);
    const radius = $("#provider-radius");
    if (radius){
      radius.value = s.radius_mi || "25";
      radius.disabled = !/^\d{5}$/.test(s.zip || "");
      radius.dispatchEvent(new Event("input"));
    }
  }
  function copilotApplyToDirectory(filters){
    applyCopilotFilters(filters);
    S.providerOffset = 0;
    syncProviderControls();
    showPage("providers");   // makes the page active + loads facets + loadProviders
    S.activeCounts = S.facetCategories;
    paintCounts();
  }
  function copilotApplyToData(filters){
    const keys = ["q", "category", "specialty", "state_code", "zip_code", "radius_mi",
                  "resume", "contact", "source"];
    S.dataFilters = Object.fromEntries(keys.map(key => [key, filters[key] == null ? "" : String(filters[key])]));
    S.dataCursor = ""; S.dataBack = [];
    syncDataControls();
    showPage("data");
  }

  // --- Get Extension page -------------------------------------------------
  async function loadExtensionPage(){
    try {
      const c = await get("/api/extension/connect");
      $("#ext-api-base").value = c.api_base || location.origin;
      $("#ext-token").value = c.capture_token || "";
      $("#ext-platforms").innerHTML = (c.platforms || []).map(p =>
        `<div class="ext-plat"><span>${esc(p.name)}</span>`
        + `<span class="ext-badge ${p.status === "live" ? "live" : "coming"}">`
        + `${p.status === "live" ? "Live" : "Coming soon"}</span></div>`).join("");
    } catch(e) { /* recruiter-only; ignore for others */ }
  }
  async function extDownload(){
    const btn = $("#ext-download"), orig = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<span class="spinner sm"></span>Preparing…';
    try {
      const res = await fetch("/api/extension/download", {headers:{Authorization:"Bearer " + token()}});
      if (!res.ok) throw new Error("download failed");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url; a.download = "medhunt-capture-extension.zip";
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      $("#ext-download-hint").textContent = "Downloaded. Unzip it, then load it in your browser (step 2).";
    } catch(e) { $("#ext-download-hint").textContent = "Download failed — please try again."; }
    finally { btn.disabled = false; btn.innerHTML = orig; }
  }
  function wireExtension(){
    const dl = $("#ext-download");
    if (!dl) return;
    dl.onclick = extDownload;
    $("#ext-token-reveal").onclick = () => {
      const t = $("#ext-token"), show = t.type === "password";
      t.type = show ? "text" : "password";
      $("#ext-token-reveal").innerHTML = show ? '<i class="fas fa-eye-slash"></i>' : '<i class="fas fa-eye"></i>';
    };
    $("#ext-token-regen").onclick = async () => {
      if (!await confirmDialog({
        title: "Regenerate capture token",
        body: "Your current token stops working immediately. Any browser "
            + "extension still using it will need the new one pasted in.",
        confirm: "Regenerate", danger: true})) return;
      try { const r = await post("/api/extension/token", {}); $("#ext-token").value = r.capture_token; }
      catch(e) { toast(e.message || "The token was not changed.",
                       {title:"Could not regenerate", kind:"err"}); }
    };
    $$("#page-extension [data-copy]").forEach(b => b.onclick = () => {
      const el = $("#" + b.dataset.copy); if (!el) return;
      if (navigator.clipboard) navigator.clipboard.writeText(el.value);
      const i = b.querySelector("i"), prev = i.className;
      i.className = "fas fa-check"; setTimeout(() => { i.className = prev; }, 1200);
    });
  }

  // --- Travel pay calculator ---------------------------------------------
  const payMoney = value => new Intl.NumberFormat("en-US", {
    style:"currency", currency:"USD", maximumFractionDigits:0,
  }).format(Number(value) || 0);
  const payRate = value => new Intl.NumberFormat("en-US", {
    style:"currency", currency:"USD", minimumFractionDigits:2,
    maximumFractionDigits:2,
  }).format(Number(value) || 0);

  function payNumber(id, optional=false){
    const raw = ($(id).value || "").trim();
    if (optional && raw === "") return null;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error("Complete every required number before calculating.");
    return value;
  }

  function collectPayInputs(){
    const city = clean($("#calc-city").value);
    const state = clean($("#calc-state").value).toUpperCase();
    if (!city) throw new Error("Enter the assignment city.");
    if (!/^[A-Z]{2}$/.test(state)) throw new Error("Enter a two-letter US state code.");
    $("#calc-state").value = state;
    return {
      bill_rate: payNumber("#calc-bill-rate"),
      contract_weeks: payNumber("#calc-weeks"),
      hours_per_week: payNumber("#calc-hours"),
      ot_hours_per_week: payNumber("#calc-ot-hours"),
      shift_length_hours: payNumber("#calc-shift", true) || 12,
      margin_pct: payNumber("#calc-margin"),
      burden_multiplier: 1 + payNumber("#calc-burden") / 100,
      benefits_cost_per_hr: payNumber("#calc-benefits"),
      city, state_code:state,
      gsa_lodging_override: payNumber("#calc-lodging-override", true),
      mie_override: payNumber("#calc-mie-override", true),
      completion_bonus: payNumber("#calc-bonus"),
      travel_allowance: payNumber("#calc-travel"),
      reimbursements: payNumber("#calc-reimbursements"),
      tax_rate: payNumber("#calc-tax") / 100,
      travel_start: ($("#calc-start").value || "").trim() || null,
      travel_end: ($("#calc-end").value || "").trim() || null,
    };
  }

  function payLine(label, value, strong=false){
    return `<div class="calc-line${strong ? " is-total" : ""}"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
  }

  function payOption(option, featured=false){
    return `<article class="calc-option${featured ? " featured" : ""}">
      <div class="calc-option-head"><div><span>${featured ? "Recommended comparison" : "Baseline"}</span>
        <h3>${esc(option.label)}</h3></div>${featured ? '<i class="fas fa-sparkles"></i>' : ""}</div>
      ${payLine("Taxable hourly rate", `${payRate(option.taxable_rate)}/hr`)}
      ${payLine("Overtime rate", `${payRate(option.ot_rate)}/hr`)}
      ${payLine("Weekly taxable gross", payMoney(option.weekly_taxable_gross))}
      ${payLine("Weekly tax-free stipend", payMoney(option.weekly_tax_free))}
      ${payLine("Weekly package total", payMoney(option.weekly_total), true)}
      <div class="calc-net"><span>Estimated weekly take-home</span><b>${payMoney(option.est_weekly_net)}</b></div>
      <div class="calc-contract"><span>Full contract</span><b>${payMoney(option.contract_total)}</b></div>
    </article>`;
  }

  function seasonalNote(d){
    const sl = d.breakdown && d.breakdown.seasonal_lodging;
    if (!sl) return "";
    const vals = Object.values(d.gsa.monthly || {});
    const flat = vals.length && Math.max(...vals) === Math.min(...vals);
    if (flat)
      return `<p class="calc-rate-note flat"><i class="fas fa-circle-info"></i>${esc(d.gsa.city)}'s GSA lodging is <b>${payMoney(d.gsa.lodging)}/night every month</b> — so changing the travel dates won't change the stipend for this location. Seasonal cities (e.g. Aspen, CO) do.</p>`;
    return `<p class="calc-rate-note season"><i class="fas fa-calendar-check"></i>Seasonal rate for these dates: <b>${payMoney(sl.daily)}/night</b> lodging (${esc((sl.months || []).join(", "))}), used in place of the annual maximum.</p>`;
  }
  function overtimeNote(d){
    const ot = d.breakdown && d.breakdown.overtime;
    if (!ot || ot.mode !== "california") return "";
    const parts = [`${ot.straight_hours}h regular`];
    if (ot.ot_hours) parts.push(`${ot.ot_hours}h at 1.5×`);
    if (ot.dt_hours) parts.push(`${ot.dt_hours}h at 2×`);
    return `<p class="calc-rate-note ca"><i class="fas fa-scale-balanced"></i>California overtime `
         + `applied (${ot.shift_length}h shifts): <b>${parts.join(" + ")}</b> per week. `
         + `CA pays 1.5× after 8h/day and 2× after 12h/day, unlike the federal weekly-only rule.</p>`;
  }
  function gsaTripTotal(p){
    return `<div class="gsa-trip">
      <div class="gsa-trip-head"><i class="fas fa-building-columns"></i>
        <span>Max GSA per-diem · ${esc(String(p.start))} to ${esc(String(p.end))}</span>
        <b>${payMoney(p.per_diem_total)}</b></div>
      <div class="gsa-trip-rows">
        <span>Lodging — ${p.nights} night${p.nights === 1 ? "" : "s"}</span><b>${payMoney(p.lodging_total)}</b>
        <span>Meals &amp; incidentals — ${p.days} day${p.days === 1 ? "" : "s"} <em>(first & last at 75%)</em></span><b>${payMoney(p.mie_total)}</b>
      </div>
      <p class="gsa-trip-foot"><i class="fas fa-circle-check"></i>Matches the official gsa.gov per-diem calculator for these dates.</p>
    </div>`;
  }
  function renderPayPackage(d){
    const box = $("#pay-calc-results");
    const live = d.gsa.source === "api.gsa.gov";
    const advantage = Number(d.perdiem_advantage) || 0;
    const source = live ? "Live GSA rate" : "Offline GSA estimate";
    box.innerHTML = `<div class="calc-rate-card">
        <div class="calc-rate-head"><div><i class="fas fa-location-dot"></i>
          <strong>${esc(d.gsa.city)}, ${esc(d.gsa.state_code)}</strong></div>
          <span class="calc-source ${live ? "live" : "estimate"}">${esc(source)} · FY${esc(d.gsa.fiscal_year)}</span></div>
        <div class="calc-rate-grid">
          <div><span>Lodging</span><b>${payMoney((d.breakdown && d.breakdown.seasonal_lodging) ? d.breakdown.seasonal_lodging.daily : d.gsa.lodging)}</b><small>${(d.breakdown && d.breakdown.seasonal_lodging) ? "per night · your dates" : "per night"}</small></div>
          <div><span>Meals &amp; incidentals</span><b>${payMoney(d.gsa.mie)}</b><small>per day</small></div>
          <div><span>Weekly tax-free</span><b>${payMoney((d.breakdown && d.breakdown.weekly_tax_free_total != null) ? d.breakdown.weekly_tax_free_total : d.gsa.weekly_max_tax_free)}</b><small>per week</small></div>
        </div>
        ${seasonalNote(d)}
        ${overtimeNote(d)}
        ${(d.breakdown && d.breakdown.gsa_perdiem) ? gsaTripTotal(d.breakdown.gsa_perdiem) : ""}
        ${live ? "" : `<p class="calc-rate-note"><i class="fas fa-triangle-exclamation"></i>Using built-in locality estimates${
            d.gsa.fallback_reason ? ` (${esc(d.gsa.fallback_reason)})` : ""}. Confirm the official rate before quoting a package.</p>`}
      </div>
      <div class="calc-options">${payOption(d.option_w2)}${payOption(d.option_perdiem, true)}</div>
      <div class="calc-advantage ${advantage < 0 ? "negative" : ""}">
        <div><span>Estimated take-home difference over the contract</span>
          <b>${advantage >= 0 ? "+" : ""}${payMoney(advantage)}</b></div>
        <button class="btn primary" id="pay-calc-save" type="button"><i class="fas fa-bookmark"></i>Save comparison</button>
      </div>
      <div class="calc-breakdown">
        <span>Pay pool ${payRate(d.breakdown.pool_per_hr)}/hr</span>
        <span>Margin ${payRate(d.breakdown.agency_margin_per_hr)}/hr</span>
        <span>Weekly stipend ${payMoney(d.breakdown.weekly_tax_free_total)}/wk</span>
      </div>`;
    $("#pay-calc-save").onclick = savePayPackage;
  }

  async function calculatePayPackage(e){
    if (e) e.preventDefault();
    const form = $("#pay-calc-form"), error = $("#calc-form-error");
    if (!form.reportValidity()) return;
    const button = $("#pay-calc-submit"), original = button.innerHTML;
    error.textContent = "";
    try {
      const inputs = collectPayInputs();
      button.disabled = true;
      button.innerHTML = '<span class="spinner sm"></span>Calculating…';
      $("#pay-calc-results").innerHTML = loading("Looking up the location and calculating both packages...");
      const result = await post("/api/gsa/pay-package/calculate", inputs);
      S.payInputs = inputs;
      S.payPackage = result;
      renderPayPackage(result);
    } catch(e) {
      const message = e.status === 422
        ? "Those assumptions do not produce a valid pay package. Check the bill rate, margin, burden and benefits."
        : (e.message || "The pay package could not be calculated.");
      error.textContent = message;
      $("#pay-calc-results").innerHTML = errorState("Could not calculate this package", message);
    } finally {
      button.disabled = false;
      button.innerHTML = original;
    }
  }

  async function savePayPackage(){
    if (!S.payInputs || !S.payPackage) return;
    const values = await formDialog({
      title:"Save pay comparison", submit:"Save comparison",
      intro:"Give this package a recognizable name for your recruiter workspace.",
      fields:[{name:"label", label:"Comparison name", required:true, wide:true,
               value:`${S.payPackage.gsa.city}, ${S.payPackage.gsa.state_code} · ${S.payInputs.contract_weeks} weeks`}],
    });
    if (!values) return;
    try {
      await post("/api/gsa/pay-package/save", {
        label:values.label, inputs:S.payInputs, result:S.payPackage,
      });
      toast("The pay comparison is available below.", {title:"Comparison saved"});
      loadSavedPayPackages();
    } catch(e) {
      toast(e.message || "The comparison was not saved.", {title:"Could not save", kind:"err"});
    }
  }

  async function loadSavedPayPackages(){
    const box = $("#pay-calc-saved");
    if (!box || !isRecruiter()) return;
    box.innerHTML = '<div class="calc-saved-empty"><span class="spinner sm dark"></span>Loading saved comparisons…</div>';
    try {
      const rows = await get("/api/gsa/pay-package/saved");
      box.innerHTML = rows.length ? rows.slice(0, 8).map(row => {
        const result = row.result || {}, gsa = result.gsa || {}, pd = result.option_perdiem || {};
        const when = row.created_at ? new Date(row.created_at).toLocaleDateString([], {month:"short", day:"numeric", year:"numeric"}) : "";
        return `<article class="calc-saved-row"><div class="calc-saved-icon"><i class="fas fa-calculator"></i></div>
          <div><strong>${esc(row.label || "Saved pay package")}</strong>
            <span>${esc([gsa.city, gsa.state_code].filter(Boolean).join(", ") || "Location not recorded")} · ${esc(when)}</span></div>
          <div class="calc-saved-value"><b>${payMoney(pd.est_weekly_net)}</b><span>est. weekly take-home</span></div></article>`;
      }).join("") : '<div class="calc-saved-empty"><i class="fas fa-bookmark"></i>No comparisons saved yet.</div>';
    } catch(e) {
      box.innerHTML = '<div class="calc-saved-empty"><i class="fas fa-triangle-exclamation"></i>Saved comparisons could not be loaded.</div>';
    }
  }

  function loadPayCalculator(){
    if (isRecruiter()) loadSavedPayPackages();
  }

  // --- Seeker Pay Tools (candidate-framed pay calculator) ------------------
  function renderPayTools(d){
    const box = $("#pt-results");
    const live = d.gsa.source === "api.gsa.gov";
    const advantage = Number(d.perdiem_advantage) || 0;
    const source = live ? "Live GSA rate" : "Offline GSA estimate";
    box.innerHTML = `<div class="calc-rate-card">
        <div class="calc-rate-head"><div><i class="fas fa-location-dot"></i>
          <strong>${esc(d.gsa.city)}, ${esc(d.gsa.state_code)}</strong></div>
          <span class="calc-source ${live ? "live" : "estimate"}">${esc(source)} · FY${esc(d.gsa.fiscal_year)}</span></div>
        <div class="calc-rate-grid">
          <div><span>Lodging</span><b>${payMoney((d.breakdown && d.breakdown.seasonal_lodging) ? d.breakdown.seasonal_lodging.daily : d.gsa.lodging)}</b><small>${(d.breakdown && d.breakdown.seasonal_lodging) ? "tax-free / night · your dates" : "tax-free / night"}</small></div>
          <div><span>Meals &amp; incidentals</span><b>${payMoney(d.gsa.mie)}</b><small>tax-free / day</small></div>
          <div><span>Weekly tax-free</span><b>${payMoney((d.breakdown && d.breakdown.weekly_tax_free_total != null) ? d.breakdown.weekly_tax_free_total : d.gsa.weekly_max_tax_free)}</b><small>per week</small></div>
        </div>
        ${seasonalNote(d)}
        ${overtimeNote(d)}
        ${(d.breakdown && d.breakdown.gsa_perdiem) ? gsaTripTotal(d.breakdown.gsa_perdiem) : ""}
        ${live ? "" : `<p class="calc-rate-note"><i class="fas fa-triangle-exclamation"></i>Using built-in locality estimates${
            d.gsa.fallback_reason ? ` (${esc(d.gsa.fallback_reason)})` : ""}. Confirm the figure with the agency before you sign.</p>`}
      </div>
      <div class="calc-options">${payOption(d.option_w2)}${payOption(d.option_perdiem, true)}</div>
      <div class="calc-advantage ${advantage < 0 ? "negative" : ""}">
        <div><span>Take-home difference over the contract (per-diem vs straight W2)</span>
          <b>${advantage >= 0 ? "+" : ""}${payMoney(advantage)}</b></div>
      </div>
      <p class="calc-hint" style="margin-top:14px"><i class="fas fa-circle-info"></i>The tax-free portion applies only if you keep a qualifying tax home away from the assignment. Confirm your eligibility — this is not tax advice.</p>`;
  }
  async function calcPayTools(e){
    if (e) e.preventDefault();
    const form = $("#pt-form"), error = $("#pt-error");
    if (!form.reportValidity()) return;
    error.textContent = "";
    const inputs = {
      city: ($("#pt-city").value || "").trim(),
      state_code: ($("#pt-state").value || "").trim().toUpperCase(),
      bill_rate: parseFloat($("#pt-rate").value),
      margin_pct: 0,           // a candidate's package IS their pay pool
      burden_multiplier: 1.0,  // no employer burden from the candidate's side
      hours_per_week: parseFloat($("#pt-hours").value) || 36,
      shift_length_hours: parseFloat($("#pt-shift").value) || 12,
      contract_weeks: parseInt($("#pt-weeks").value, 10) || 13,
      tax_rate: (parseFloat($("#pt-tax").value) || 22) / 100,
    };
    const ts = ($("#pt-start").value || "").trim(), te = ($("#pt-end").value || "").trim();
    if (ts) inputs.travel_start = ts;
    if (te) inputs.travel_end = te;
    const btn = $("#pt-submit"), orig = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<span class="spinner sm"></span>Calculating…';
    $("#pt-results").innerHTML = loading("Looking up local rates and estimating your take-home...");
    try {
      const result = await post("/api/gsa/pay-package/calculate", inputs);
      renderPayTools(result);
    } catch(err) {
      const msg = err.status === 422
        ? "Check the package rate and hours — those numbers don't produce a valid estimate."
        : (err.message || "Could not calculate.");
      error.textContent = msg;
      $("#pt-results").innerHTML = errorState("Could not estimate this package", msg);
    } finally { btn.disabled = false; btn.innerHTML = orig; }
  }
  // A live note reconciling the travel-date span against the contract length.
  function updateDatesNote(startSel, endSel, weeksSel, noteSel){
    const note = $(noteSel);
    if (!note) return;
    const s = ($(startSel).value || "").trim(), e = ($(endSel).value || "").trim();
    if (!s || !e){ note.innerHTML = ""; note.className = "calc-dates-note"; return; }
    const d1 = new Date(s + "T00:00:00"), d2 = new Date(e + "T00:00:00");
    if (isNaN(d1.getTime()) || isNaN(d2.getTime()) || d2 < d1){
      note.innerHTML = `<i class="fas fa-triangle-exclamation"></i>The end date must be on or after the start date.`;
      note.className = "calc-dates-note warn"; return;
    }
    const days = Math.round((d2 - d1) / 86400000) + 1;
    const wkR = Math.round((days / 7) * 10) / 10;
    const wkStr = Number.isInteger(wkR) ? String(wkR) : wkR.toFixed(1);
    const contract = parseFloat($(weeksSel).value) || 0;
    if (contract && days !== contract * 7){
      note.innerHTML = `<i class="fas fa-circle-info"></i>These dates span <b>${wkStr} weeks</b> (${days} days) — but the contract length is set to <b>${contract} weeks</b> (${contract * 7} days). Adjust one so they match.`;
      note.className = "calc-dates-note warn";
    } else {
      note.innerHTML = `<i class="fas fa-circle-check"></i>These dates span <b>${wkStr} weeks</b> (${days} days).`;
      note.className = "calc-dates-note ok";
    }
  }
  function wireDatesNote(startSel, endSel, weeksSel, noteSel){
    [startSel, endSel, weeksSel].forEach(sel => {
      const el = $(sel);
      if (el) el.addEventListener("input", () => updateDatesNote(startSel, endSel, weeksSel, noteSel));
    });
    updateDatesNote(startSel, endSel, weeksSel, noteSel);
  }
  function wirePayTools(){
    const form = $("#pt-form");
    if (!form) return;
    form.addEventListener("submit", calcPayTools);
    const st = $("#pt-state");
    if (st) st.addEventListener("input", e => {
      e.target.value = e.target.value.replace(/[^a-z]/gi, "").toUpperCase().slice(0, 2); });
    wireDatesNote("#pt-start", "#pt-end", "#pt-weeks", "#pt-dates-note");
  }

  function wirePayCalculator(){
    const form = $("#pay-calc-form");
    if (!form) return;
    form.addEventListener("submit", calculatePayPackage);
    $("#calc-state").addEventListener("input", e => { e.target.value = e.target.value.replace(/[^a-z]/gi, "").toUpperCase().slice(0, 2); });
    wireDatesNote("#calc-start", "#calc-end", "#calc-weeks", "#calc-dates-note");
    form.addEventListener("reset", () => setTimeout(() => {
      S.payInputs = null; S.payPackage = null;
      $("#calc-form-error").textContent = "";
      $("#pay-calc-results").innerHTML = `<div class="calc-empty"><i class="fas fa-chart-column"></i>
        <strong>Your package comparison will appear here</strong>
        <span>Enter the contract terms and calculate to compare weekly and full-contract pay.</span></div>`;
      updateDatesNote("#calc-start", "#calc-end", "#calc-weeks", "#calc-dates-note");
    }, 0));
  }

  // Keep the public tour entirely local. Never query the private directories.
  function wireHomeDemo(){
    const specialty = $("#lp-specialty");
    const profiles = $$("#lp-matches li");
    const saved = new Set();
    const overview = $(".lp-overview");
    const results = $(".lp-results");
    $("#lp-total").textContent = profiles.length;
    $("#lp-areas").textContent = new Set(profiles.map(row => row.dataset.specialty)).size;
    let inPool = false;
    function renderTour(){
      overview.hidden = true;
      results.hidden = false;
      $("#lp-dashboard").setAttribute("aria-pressed", "false");
      $("#lp-search").setAttribute("aria-pressed", String(!inPool));
      $("#lp-pool").setAttribute("aria-pressed", String(inPool));
      $("#lp-saved").textContent = saved.size;
      $("#lp-demo-title").textContent = inPool ? "Talent pool" : "Candidate search";
      specialty.hidden = inPool;
      $("#lp-pool-empty").hidden = !inPool || saved.size > 0;
      let count = 0;
      for (const row of profiles){
        const selected = saved.has(row);
        row.hidden = inPool ? !selected : !!specialty.value && row.dataset.specialty !== specialty.value;
        if (!row.hidden) count++;
        const name = $("strong", row).textContent;
        const button = $("button", row);
        button.setAttribute("aria-pressed", String(selected));
        button.setAttribute("aria-label", selected ? "Remove " + name + " from sample pool" : "Save " + name + " to sample pool");
        $("span", button).textContent = inPool ? "Remove" : selected ? "Saved" : "Save";
        $("i", button).className = inPool ? "fas fa-minus" : selected ? "fas fa-check" : "fas fa-plus";
      }
      $("#lp-count").textContent = inPool
        ? count + (count === 1 ? " saved candidate" : " saved candidates")
        : count + (count === 1 ? " sample match" : " sample matches") + " · " + saved.size + " saved";
    }
    function search(area){
      inPool = false;
      specialty.value = area;
      renderTour();
    }
    for (const row of profiles){
      $("button", row).onclick = () => {
        if (saved.has(row)) saved.delete(row);
        else saved.add(row);
        renderTour();
        if (inPool) $("#lp-pool").focus({preventScroll:true});
      };
    }
    $("#lp-dashboard").onclick = () => {
      $("#lp-search").setAttribute("aria-pressed", "false");
      $("#lp-pool").setAttribute("aria-pressed", "false");
      $("#lp-dashboard").setAttribute("aria-pressed", "true");
      results.hidden = true;
      overview.hidden = false;
      $("#lp-total-saved").textContent = saved.size;
      $("#lp-pool-summary").textContent = saved.size
        ? Array.from(saved, row => $("strong", row).textContent).join(" · ")
        : "Save a candidate to start your shortlist.";
      $("#lp-next").textContent = saved.size ? "View talent pool →" : "Browse candidates →";
    };
    $("#lp-next").onclick = () => {
      const destination = saved.size ? $("#lp-pool") : $("#lp-search");
      destination.click();
      destination.focus({preventScroll:true});
    };
    specialty.onchange = renderTour;
    $("#lp-pool").onclick = () => { inPool = true; renderTour(); };
    $("#lp-search").onclick = () => search(specialty.value);
    $("#lp-return").onclick = () => { search(specialty.value); specialty.focus(); };
    $$("#landing [data-area]").forEach(link => link.onclick = () => search(link.dataset.area));
    renderTour();

    const examples = {
      ICU: ["Find registered nurses in Austin who work in intensive care.", "Registered nurse", "ICU"],
      Medicine: ["Show me family medicine physicians in Austin, Texas.", "Physician", "Family medicine"],
      Therapy: ["Find physical therapists in Austin with orthopedic experience.", "Physical therapist", "Orthopedics"]
    };
    const choices = $$(".lp-examples button");
    function showExample(choice){
      const area = choice.dataset.example;
      const [query, role, focus] = examples[area];
      choices.forEach(button => button.setAttribute("aria-pressed", String(button === choice)));
      $("#lp-query").textContent = query;
      $("#lp-tokens").replaceChildren(...[role, focus, "Austin, TX"].map(value => {
        const token = document.createElement("li");
        token.textContent = value;
        return token;
      }));
      $("#lp-try").onclick = () => search(area);
    }
    choices.forEach(button => button.onclick = () => showExample(button));
    showExample(choices[0]);
  }

  function wirePublicEntry(){
    const menu = $("#lp-menu");
    const closeMenu = () => menu.setAttribute("aria-expanded", "false");
    $("#lp-links").addEventListener("focusout", e => {
      if (!e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== menu) closeMenu();
    });
    menu.onclick = () => {
      const opening = menu.getAttribute("aria-expanded") !== "true";
      menu.setAttribute("aria-expanded", String(opening));
      if (opening) $("#lp-links a").focus();
    };
    document.addEventListener("click", e => { if (!menu.contains(e.target)) closeMenu(); });
    $("#landing").addEventListener("keydown", e => {
      if (e.key === "Escape" && menu.getAttribute("aria-expanded") === "true"){
        closeMenu();
        menu.focus();
      }
    });
    $$(".lp-switch button").forEach(button => button.onclick = () => {
      $("#lp-start").dataset.signupRole = button.dataset.role;
      $$(".lp-switch button").forEach(option => {
        option.setAttribute("aria-pressed", String(option === button));
        document.getElementById(option.getAttribute("aria-controls")).hidden = option !== button;
      });
    });
    wireHomeDemo();

    $$("[data-auth-open]").forEach(button => button.onclick = () => {
      const mode = button.dataset.authOpen;
      const role = button.dataset.signupRole || "job_seeker";
      history.pushState({fromHome:true, role}, "", "#" + mode);
      showAuth(mode, role);
    });
    $("#auth-back").onclick = () => {
      if (history.state?.fromHome) history.back();
      else {
        history.replaceState(null, "", location.pathname + location.search);
        showLanding();
      }
    };
    $("#auth-switch").onclick = () => {
      const mode = S.authMode === "login" ? "signup" : "login";
      history.replaceState(history.state, "", "#" + mode);
      showAuth(mode);
    };
    window.addEventListener("popstate", () => {
      // Never bring public forms back over a signed-in or pending account.
      if (!$("#auth-gate").classList.contains("hidden") || !$("#landing").classList.contains("hidden")){
        showPublicView();
      }
    });
    $$("input[name='signup-role']").forEach(input => input.onchange = () => {
      history.replaceState({...history.state, role:input.value}, "", location.href);
    });
    $("#auth-form").onsubmit = event => { event.preventDefault(); submitAuth(); };
    $("#auth-form").oninput = clearAuthError;
    $("#auth-pw-toggle").onclick = () => setPasswordVisible($("#auth-password").type === "password");
    const forgot = $("#auth-forgot");
    if (forgot) forgot.onclick = async () => {
      const v = await formDialog({
        title: "Reset your password",
        intro: "We'll email you a link if that address has an account.",
        submit: "Send reset link",
        fields: [{name:"email", label:"Email address", type:"email", required:true,
                  wide:true, value:($("#auth-email").value || "").trim()}],
      });
      if (!v) return;
      try {
        await post("/api/auth/password-reset/request", {email: v.email});
      } catch(e) { /* never reveal whether the address exists */ }
      toast("If that address has an account, a reset link is on its way.",
            {title:"Check your email", ms:6000});
    };
  }

  function wire(){
    wirePublicEntry();
    $$(".nav-item,.top-user,.top-actions .icon-btn,.credit-chip,.hero-band .btn,.logo").forEach(el => el.addEventListener("click", e => { const page = el.dataset.page; if (page) { e.preventDefault(); showPage(page); } }));
    const mobileMenu = $("#mobile-menu-toggle");
    if (mobileMenu) mobileMenu.onclick = () => setMobileMenu(mobileMenu.getAttribute("aria-expanded") !== "true");
    document.addEventListener("click", e => {
      const sidebar = $(".app-shell .sidebar");
      if (sidebar && sidebar.classList.contains("nav-open") && !sidebar.contains(e.target)) setMobileMenu(false);
    });
    document.addEventListener("keydown", e => {
      if (e.key === "Escape" && $(".app-shell .sidebar")?.classList.contains("nav-open")) {
        setMobileMenu(false);
        mobileMenu?.focus();
      }
    });
    $("#dash-saved-all").onclick = e => {
      const button = e.currentTarget;
      setDashSavedCount(Number(button.dataset.count), button.getAttribute("aria-expanded") !== "true");
    };
    $("#page-dashboard").addEventListener("click", e => {
      const reply = e.target.closest("[data-dash-thread]");
      if (reply){
        showPage("messages", {threadId:reply.dataset.dashThread});
        window.scrollTo(0, 0);
        return;
      }
      const entry = e.target.closest("[data-dash-pool]");
      if (entry){
        showPage("pools", {poolId:entry.dataset.dashPool});
        window.scrollTo(0, 0);
        return;
      }
      const saved = e.target.closest("[data-dash-search]");
      if (saved) return applySavedSearch(saved.dataset.dashSearch);
      const target = e.target.closest("[data-page]");
      if (target?.dataset.page === "saved"){
        setDashSavedCount(Number($("#dash-saved-all").dataset.count), true);
        $("#dash-saved-title").focus();
      } else if (target){
        showPage(target.dataset.page);
        window.scrollTo(0, 0);
      }
    });
    $("#logout-btn").onclick = async () => {
      // Revoke the server-side refresh session as well as clearing this browser.
      // Clearing localStorage alone leaves a copied refresh token usable.
      const rt = localStorage.getItem("hb_refresh");
      if (rt) {
        try {
          await fetch("/api/auth/logout", {
            method:"POST", headers:{"Content-Type":"application/json"},
            cache:"no-store", keepalive:true,
            body:JSON.stringify({refresh_token:rt}),
          });
        } catch(e) { /* local sign-out must still succeed while offline */ }
      }
      setToken(""); setRefresh(""); location.reload();
    };
    // Verification gate (only reached when email delivery is on).
    const vCont = $("#verify-continue");
    if (vCont) vCont.onclick = async () => {
      verifyMsg("Checking…", "");
      const ok = await loadMe();
      if (ok === true) {
        if (await acceptStashedInvite()) await loadMe();
        enterAppPages();
      }
      else if (ok === "pending") verifyMsg("Not verified yet — open the link in your email, then try again.", "err");
      else { setToken(""); setRefresh(""); location.reload(); }
    };
    const vResend = $("#verify-resend");
    if (vResend) vResend.onclick = async () => {
      verifyMsg("Sending…", "");
      try { await post("/api/auth/email/request-verification", {}); verifyMsg("Sent — check your inbox.", "ok"); }
      catch(e) { verifyMsg(e.message || "Could not resend the email.", "err"); }
    };
    const vSignout = $("#verify-signout");
    if (vSignout) vSignout.onclick = () => { setToken(""); setRefresh(""); location.reload(); };
    ["job-q","job-type","job-state"].forEach(id => { const el = $("#" + id); el.addEventListener(id === "job-q" ? "input" : "change", debounce(loadJobs, 250)); });
    wireProviderSearch();
    wireDataSearch();
    $("#data-select-all").onchange = e => {
      S.dataLastItems.forEach(p => e.target.checked ? S.dataSelected.add(p.source_record_key) : S.dataSelected.delete(p.source_record_key));
      repaintDataRows();
    };
    $("#data-bulk-clear").onclick = () => { S.dataSelected.clear(); repaintDataRows(); };
    $("#data-bulk-find-contact").onclick = async () => {
      const keys = eligibleDataKeys();
      if (!keys.length || keys.length > 50) return;
      const ok = await confirmDialog({title:"Find contacts for " + keys.length + (keys.length === 1 ? " record?" : " records?"),
        body:"Successful matches may use reveal credits. Records from the extension are excluded.", confirm:"Find contacts"});
      if (ok) findDataContacts(keys);
    };
    document.body.addEventListener("click", e => {
      const apply = e.target.closest("[data-apply]"); if (apply) applyJob(apply.dataset.apply);
      const resume = e.target.closest("[data-resume]"); if (resume) viewResume(resume.dataset.resume);
      const dl = e.target.closest("[data-download-resume]"); if (dl) downloadResume(dl.dataset.downloadResume, dl.dataset.resumeName, dl);
      const release = e.target.closest("[data-release]"); if (release) releaseContact(release.dataset.release);
      const lookup = e.target.closest("[data-lookup]"); if (lookup) lookupContact(lookup.dataset.lookup);
      const directoryLookup = e.target.closest("[data-directory-lookup]"); if (directoryLookup) lookupDirectoryContact(directoryLookup.dataset.directoryLookup);
      const dataReveal = e.target.closest("[data-data-reveal]"); if (dataReveal) revealData(dataReveal.dataset.dataReveal);
      const dataResume = e.target.closest("[data-data-resume]"); if (dataResume) viewDataResume(dataResume.dataset.dataResume);
      const dataLookup = e.target.closest("[data-data-lookup]"); if (dataLookup) findDataContacts([dataLookup.dataset.dataLookup]);
      const dataPick = e.target.closest("[data-data-pick]");
      if (dataPick) { dataPick.checked ? S.dataSelected.add(dataPick.dataset.dataPick) : S.dataSelected.delete(dataPick.dataset.dataPick); renderDataBulkActions(); }
      const sub = e.target.closest("[data-submit]"); if (sub) submitCandidate(sub.dataset.submit);
      const message = e.target.closest("[data-message]"); if (message) messageCandidate(message.dataset.message);
      const pick = e.target.closest("[data-pick]");
      if (pick) togglePick(pick.dataset.pick, pick.checked);
      const source = e.target.closest("[data-source]"); if (source) sourceForJob(source.dataset.source);
      const applicants = e.target.closest("[data-applicants]"); if (applicants) reviewApplicants(applicants.dataset.applicants);
      const jobview = e.target.closest("[data-jobview]"); if (jobview) openJobDetail(jobview.dataset.jobview);
      const save = e.target.closest("[data-pool-save]");
      if (save){ e.stopPropagation(); openPoolMenu(save, save.dataset.poolSave); }
      else if (!e.target.closest(".pool-menu")) closePoolMenu();
      const aSusp = e.target.closest("[data-admin-suspend]");
      if (aSusp) adminUpdateUser(aSusp.dataset.adminSuspend, {status:"suspended"});
      const aAct = e.target.closest("[data-admin-activate]");
      if (aAct) adminUpdateUser(aAct.dataset.adminActivate, {status:"active"});
      const aTab = e.target.closest(".admin-tab");
      if (aTab) showAdminTab(aTab.dataset.atab);
      const mApprove = e.target.closest("[data-medhunt-approve]");
      if (mApprove) approveMedhuntDevice(mApprove);
      const mConversation = e.target.closest("[data-medhunt-conversation]");
      if (mConversation) openMedhuntConversation(mConversation);
      const aUser = e.target.closest("[data-admin-user]");
      if (aUser) openAdminUser(aUser.dataset.adminUser);
      const aOrg = e.target.closest("[data-admin-org]");
      if (aOrg) openAdminOrg(aOrg.dataset.adminOrg);
      const jFeat = e.target.closest("[data-admin-job-feature]");
      if (jFeat) adminModerateJob(jFeat.dataset.adminJobFeature, {is_featured:true});
      const jUnfeat = e.target.closest("[data-admin-job-unfeature]");
      if (jUnfeat) adminModerateJob(jUnfeat.dataset.adminJobUnfeature, {is_featured:false});
      const jPause = e.target.closest("[data-admin-job-pause]");
      if (jPause) adminModerateJob(jPause.dataset.adminJobPause, {status:"paused"});
      const jAct = e.target.closest("[data-admin-job-activate]");
      if (jAct) adminModerateJob(jAct.dataset.adminJobActivate, {status:"active"});
      const jDel = e.target.closest("[data-admin-job-delete]");
      if (jDel) adminDeleteJob(jDel.dataset.adminJobDelete);
      if (e.target.closest("[data-close-modal]") || e.target.classList.contains("modal")) $("#modal-root").innerHTML = "";
    });
    // Admin: role dropdown change → update the user's role.
    document.body.addEventListener("change", e => {
      const rs = e.target.closest("[data-admin-role]");
      if (rs) adminUpdateUser(rs.dataset.adminRole, {role: rs.value});
      const ats = e.target.closest("[data-admin-ats]");
      if (ats) adminUpdateUser(ats.dataset.userId, {
        [`medhunt_${ats.dataset.adminAts}_enabled`]: ats.checked,
      });
    });
    // Admin: search + filter controls (debounced search, immediate selects).
    let adminUserT, adminOrgT;
    const auq = $("#admin-user-q");
    if (auq) auq.addEventListener("input", () => {
      clearTimeout(adminUserT);
      adminUserT = setTimeout(() => { ADMIN.uOffset = 0; loadAdminUsers(); }, 300);
    });
    const aur = $("#admin-user-role");
    if (aur) aur.onchange = () => { ADMIN.uOffset = 0; loadAdminUsers(); };
    const aus = $("#admin-user-status");
    if (aus) aus.onchange = () => { ADMIN.uOffset = 0; loadAdminUsers(); };
    const aoq = $("#admin-org-q");
    if (aoq) aoq.addEventListener("input", () => {
      clearTimeout(adminOrgT);
      adminOrgT = setTimeout(() => { ADMIN.oOffset = 0; loadAdminOrgs(); }, 300);
    });
    const aOrgNew = $("#admin-org-new");
    if (aOrgNew) aOrgNew.onclick = adminNewOrg;
    let adminJobT;
    const ajq = $("#admin-job-q");
    if (ajq) ajq.addEventListener("input", () => {
      clearTimeout(adminJobT);
      adminJobT = setTimeout(() => { ADMIN.jOffset = 0; loadAdminJobs(); }, 300);
    });
    const ajs = $("#admin-job-status");
    if (ajs) ajs.onchange = () => { ADMIN.jOffset = 0; loadAdminJobs(); };
    const poolNew = $("#pool-new");
    if (poolNew) poolNew.onclick = () => createPool();
    setupPoolNavigation();
    const matchBack = $("#match-back");
    if (matchBack) matchBack.onclick = () => showPage("jobs");
    const applicantsBack = $("#applicants-back");
    if (applicantsBack) applicantsBack.onclick = () => showPage("employer");
    const bulkAll = $("#bulk-all");
    if (bulkAll) bulkAll.onchange = () => {
      // Capture the intent first: togglePick re-renders the bar, which rewrites
      // this checkbox's own state mid-loop and would flip the remaining rows.
      const on = bulkAll.checked;
      $$("#providers-grid .row-check").forEach(b => {
        b.checked = on;
        togglePick(b.dataset.pick, on);
      });
      bulkAll.checked = on;
    };
    const bulkPool = $("#bulk-to-pool");
    if (bulkPool) bulkPool.onclick = bulkAddToPool;
    const bulkFind = $("#bulk-find-contact");
    if (bulkFind) bulkFind.onclick = bulkLookupContacts;
    const bulkReveal = $("#bulk-reveal");
    if (bulkReveal) bulkReveal.onclick = bulkRevealContacts;
    const bulkClear = $("#bulk-clear");
    const providerSelectAll = $("#provider-select-all");
    if (providerSelectAll) providerSelectAll.onchange = () => {
      const on = providerSelectAll.checked;
      $$("#providers-grid .row-check").forEach(box => {
        if (on) S.selected.add(box.dataset.pick); else S.selected.delete(box.dataset.pick);
      });
      $$("[data-pick]").forEach(box => {
        box.checked = S.selected.has(box.dataset.pick);
        box.closest("tr")?.classList.toggle("is-selected", box.checked);
      });
      renderBulkBar();
      renderProviderBulkActions();
    };
    const directoryBulkFind = $("#provider-bulk-find-contact");
    if (directoryBulkFind) directoryBulkFind.onclick = bulkLookupDirectoryContacts;
    const directoryBulkClear = $("#provider-bulk-clear");
    if (directoryBulkClear) directoryBulkClear.onclick = clearSelection;
    if (bulkClear) bulkClear.onclick = clearSelection;
    const pfEdit = $("#profile-edit");
    if (pfEdit) pfEdit.onclick = openProfileForm;
    const pfCancel = $("#profile-cancel");
    if (pfCancel) pfCancel.onclick = closeProfileForm;
    const pfForm = $("#profile-form");
    if (pfForm) pfForm.addEventListener("submit", saveProfile);
    const alertNew = $("#alert-new");
    if (alertNew) alertNew.onclick = newJobAlert;
    const searchSave = $("#search-save");
    if (searchSave) searchSave.onclick = saveCurrentSearch;
    const jobNew = $("#job-new");
    if (jobNew) jobNew.onclick = postJob;
    const clientNew = $("#client-new");
    if (clientNew) clientNew.onclick = () => newClient();
    const msgNew = $("#msg-new");
    if (msgNew) msgNew.onclick = () => {
      showPage("providers");
      toast("Find a candidate and use the message icon to start a conversation.",
            {kind:"info", ms:6000});
    };
    const walletAddLic = $("#wallet-add-lic");
    if (walletAddLic) walletAddLic.onclick = addCredential;
    const walletAddCert = $("#wallet-add-cert");
    if (walletAddCert) walletAddCert.onclick = addCertification;
    const credShare = $("#cred-share");
    if (credShare) credShare.onclick = copyCredentialSummary;
    const tmplNew = $("#tmpl-new");
    if (tmplNew) tmplNew.onclick = () => newTemplate();
    const campNew = $("#camp-new");
    if (campNew) campNew.onclick = () => newCampaign();
    wireMessages();
    $("#resume-drop").onclick = () => $("#resume-file").click();
    $("#resume-file").onchange = () => { if ($("#resume-file").files[0]) uploadResume($("#resume-file").files[0]); };
    wireAi();
    wireJobAi();
    wireExtension();
    wirePayCalculator();
    wirePayTools();
  }
  // --- Dialogs & toasts ----------------------------------------------------
  // Browser prompt() chains were the worst of the interface: adding a licence
  // meant four sequential dialogs with no way back and no validation. These
  // collect a whole form at once and report the result without blocking.

  function toast(message, {title = "", kind = "ok", ms = 4200} = {}){
    const root = $("#toast-root");
    if (!root) return;
    const icon = kind === "err" ? "fa-circle-exclamation"
               : kind === "info" ? "fa-circle-info" : "fa-circle-check";
    const el = document.createElement("div");
    el.className = "toast " + kind;
    el.innerHTML = `<i class="fas ${icon}"></i><div>${
      title ? `<b>${esc(title)}</b>` : ""}<span>${esc(message)}</span></div>`;
    root.appendChild(el);
    setTimeout(() => {
      el.style.transition = "opacity .2s"; el.style.opacity = "0";
      setTimeout(() => el.remove(), 220);
    }, ms);
  }

  function formDialog({title, intro = "", fields = [], submit = "Save"}){
    return new Promise(resolve => {
      const control = f => {
        const common = `name="${f.name}" class="input"${f.required ? " required" : ""}` +
                       `${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ""}`;
        const val = f.value == null ? "" : String(f.value);
        if (f.type === "select")
          return `<select ${common}>${(f.options || []).map(o => {
            const v = Array.isArray(o) ? o[0] : (o && typeof o === "object" ? o.value : o);
            const label = Array.isArray(o) ? o[1] : (o && typeof o === "object" ? o.label : o);
            return `<option value="${esc(v)}"${String(val) === String(v) ? " selected" : ""}>${esc(label)}</option>`;
          }).join("")}</select>`;
        if (f.type === "textarea") return `<textarea ${common} rows="3">${esc(val)}</textarea>`;
        if (f.type === "checkbox") return `<input type="checkbox" name="${f.name}"${f.value ? " checked" : ""}>`;
        const bounds = f.type === "number"
          ? `${f.min != null ? ` min="${esc(f.min)}"` : ""}${f.max != null ? ` max="${esc(f.max)}"` : ""}`
          : `${f.max ? ` maxlength="${esc(f.max)}"` : ""}`;
        return `<input type="${f.type || "text"}" ${common} value="${esc(val)}"${
          f.step ? ` step="${f.step}"` : ""}${bounds}>`;
      };
      $("#modal-root").innerHTML = `
        <div class="modal"><div class="modal-card form-card">
          <div class="modal-head"><strong>${esc(title)}</strong>
            <button class="icon-btn" data-dlg-x><i class="fas fa-xmark"></i></button></div>
          <form id="dlg-form"><div class="dlg-body">
            ${intro ? `<p class="dlg-intro">${esc(intro)}</p>` : ""}
            <div class="dlg-grid">${fields.map(f => f.type === "checkbox"
              ? `<label class="dlg-check">${control(f)}${esc(f.label)}</label>`
              : `<label class="${f.wide ? "dlg-wide" : ""}">${esc(f.label)}${
                  f.hint ? ` <span class="dlg-hint">${esc(f.hint)}</span>` : ""}${control(f)}</label>`
            ).join("")}</div></div>
          <div class="dlg-foot">
            <span class="dlg-error" id="dlg-error"></span><span class="spacer"></span>
            <button type="button" class="btn ghost" data-dlg-x>Cancel</button>
            <button type="submit" class="btn primary">${esc(submit)}</button>
          </div></form>
        </div></div>`;
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey);
        $("#modal-root").innerHTML = "";
        resolve(value);
      };
      const onKey = e => { if (e.key === "Escape") finish(null); };
      document.addEventListener("keydown", onKey);
      $$("#modal-root [data-dlg-x]").forEach(b => b.onclick = () => finish(null));
      $("#modal-root .modal").addEventListener("click", e => {
        if (e.target.classList.contains("modal")) finish(null);
      });
      $("#dlg-form").addEventListener("submit", e => {
        e.preventDefault();
        const out = {};
        fields.forEach(f => {
          const el = e.target.elements[f.name];
          if (el) out[f.name] = f.type === "checkbox" ? el.checked : (el.value || "").trim();
        });
        const missing = fields.find(f => f.required && !out[f.name]);
        if (missing){ $("#dlg-error").textContent = missing.label + " is required."; return; }
        finish(out);
      });
      const first = $("#dlg-form .input");
      if (first) setTimeout(() => first.focus(), 40);
    });
  }

  // Destructive actions get the same styled dialog as everything else, and say
  // what will actually happen rather than "Are you sure?". `danger` colours the
  // confirm button red so an erase never looks like an ordinary save.
  function confirmDialog({title, body = "", confirm: label = "Confirm", danger = false}){
    return new Promise(resolve => {
      $("#modal-root").innerHTML = `
        <div class="modal"><div class="modal-card confirm-card">
          <div class="modal-head"><strong>${esc(title)}</strong>
            <button class="icon-btn" data-dlg-x><i class="fas fa-xmark"></i></button></div>
          <div class="dlg-body"><p class="dlg-intro">${esc(body)}</p></div>
          <div class="dlg-foot"><span class="spacer"></span>
            <button type="button" class="btn ghost" data-dlg-x>Cancel</button>
            <button type="button" class="btn ${danger ? "danger" : "primary"}"
                    id="dlg-ok">${esc(label)}</button>
          </div>
        </div></div>`;
      let settled = false;
      const finish = v => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey);
        $("#modal-root").innerHTML = "";
        resolve(v);
      };
      const onKey = e => { if (e.key === "Escape") finish(false); };
      document.addEventListener("keydown", onKey);
      $$("#modal-root [data-dlg-x]").forEach(b => b.onclick = () => finish(false));
      $("#modal-root .modal").addEventListener("click", e => {
        if (e.target.classList.contains("modal")) finish(false);
      });
      $("#dlg-ok").onclick = () => finish(true);
      setTimeout(() => { const b = $("#dlg-ok"); if (b) b.focus(); }, 40);
    });
  }

  // A read-only record: figures you want to sit and look at, rather than a
  // toast that disappears while you are still reading it.
  function infoDialog(title, rows){
    return new Promise(resolve => {
      $("#modal-root").innerHTML = `
        <div class="modal"><div class="modal-card confirm-card">
          <div class="modal-head"><strong>${esc(title)}</strong>
            <button class="icon-btn" data-dlg-x><i class="fas fa-xmark"></i></button></div>
          <div class="dlg-body"><dl class="dlg-facts">${rows.map(([k, v]) =>
            `<dt>${esc(k)}</dt><dd>${esc(v == null || v === "" ? "—" : String(v))}</dd>`
          ).join("")}</dl></div>
          <div class="dlg-foot"><span class="spacer"></span>
            <button type="button" class="btn primary" data-dlg-x>Close</button></div>
        </div></div>`;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey);
        $("#modal-root").innerHTML = "";
        resolve();
      };
      const onKey = e => { if (e.key === "Escape") finish(); };
      document.addEventListener("keydown", onKey);
      $$("#modal-root [data-dlg-x]").forEach(b => b.onclick = finish);
      $("#modal-root .modal").addEventListener("click", e => {
        if (e.target.classList.contains("modal")) finish();
      });
    });
  }

  function debounce(fn, ms){ let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; }

  // --- Messaging -----------------------------------------------------------
  const del = p => api("DELETE", p);
  const ATS_STAGES = ["sourced","contacted","screening","submitted","hired","rejected"];

  function shortTime(iso){
    if (!iso) return "";
    const d = new Date(iso), now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return d.toLocaleTimeString([], {hour:"numeric", minute:"2-digit"});
    const days = Math.round((now - d) / 86400000);
    if (days < 7) return d.toLocaleDateString([], {weekday:"short"});
    return d.toLocaleDateString([], {month:"short", day:"numeric"});
  }
  function dayLabel(iso){
    const d = new Date(iso), now = new Date();
    if (d.toDateString() === now.toDateString()) return "Today";
    const y = new Date(now); y.setDate(y.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], {month:"long", day:"numeric", year:"numeric"});
  }

  async function refreshUnreadBadge(){
    if (!token()) return;
    try {
      const d = await get("/api/messages/unread-count");
      const el = $("#nav-unread");
      if (!el) return;
      el.textContent = d.unread > 99 ? "99+" : String(d.unread || "");
      el.classList.toggle("hidden", !d.unread);
      return d.unread;
    } catch(e) { /* badge is cosmetic — never break the page for it */ }
  }

  function threadItem(t){
    const preview = t.last_message
      ? (t.last_sender_is_me ? "You: " : "") + t.last_message
      : "No messages yet";
    return `<button class="msg-thread${t.unread_count ? " unread" : ""}${S.activeThread === t.thread_id ? " active" : ""}" data-thread="${t.thread_id}">
      <span class="msg-avatar">${esc(t.other_initials || "?")}</span>
      <span class="msg-thread-body">
        <span class="msg-thread-top">
          <span class="msg-thread-name">${esc(t.other_name)}</span>
          <span class="msg-thread-time">${esc(shortTime(t.last_message_at || t.created_at))}</span>
        </span>
        <span class="msg-thread-preview">${esc(preview)}</span>
      </span>
      ${t.unread_count ? `<span class="msg-unread-dot">${t.unread_count}</span>` : ""}
    </button>`;
  }

  function renderThreads(){
    const box = $("#msg-threads");
    if (!box) return;
    const q = S.msgFilter.trim().toLowerCase();
    const list = q
      ? S.threads.filter(t => (t.other_name || "").toLowerCase().includes(q)
          || (t.last_message || "").toLowerCase().includes(q))
      : S.threads;
    if (!list.length){
      box.innerHTML = `<div class="msg-empty" style="padding:28px 16px">
        <i class="fas fa-inbox"></i><h3>${q ? "No matches" : "No conversations yet"}</h3>
        <p>${q ? "Try a different search." : "Messages from candidates and recruiters land here."}</p></div>`;
      return;
    }
    box.innerHTML = list.map(threadItem).join("");
    $$("#msg-threads .msg-thread").forEach(b =>
      b.onclick = () => openThread(b.dataset.thread));
  }

  async function loadThreads({quiet=false} = {}){
    const box = $("#msg-threads");
    // Sequence guard: a slow earlier fetch must not overwrite a newer render
    // with pre-send state (same pattern as S.providerReq in the directory).
    const seq = ++S.threadsReq;
    if (box && !quiet && !S.threads.length) box.innerHTML = loading("Loading conversations...");
    try {
      const data = await get("/api/messages/threads") || [];
      if (seq !== S.threadsReq) return;
      S.threads = data;
      renderThreads();
      const total = S.threads.reduce((n,t) => n + (t.unread_count || 0), 0);
      const sub = $("#messages-sub");
      if (sub) sub.textContent = S.threads.length
        ? `${S.threads.length} conversation${S.threads.length === 1 ? "" : "s"}${total ? ` · ${total} unread` : ""}`
        : "Conversations";
      refreshUnreadBadge();
    } catch(e) {
      if (box) box.innerHTML = errorState("Could not load conversations");
    }
  }

  function renderMessages(detail){
    const box = $("#msg-bubbles");
    if (!box) return;
    const me = S.user && S.user.user_id;
    let lastDay = "";
    const html = (detail.messages || []).map(m => {
      const mine = m.sender_id === me;
      const day = dayLabel(m.created_at);
      const sep = day !== lastDay ? `<div class="msg-day">${esc(day)}</div>` : "";
      lastDay = day;
      // Non-text messages (offers, interview slots) render as system notes.
      if (m.kind && m.kind !== "text"){
        return `${sep}<div class="msg-system"><i class="fas fa-circle-info"></i> ${esc(m.body || m.kind)}</div>`;
      }
      return `${sep}<div class="msg-row ${mine ? "me" : "them"}">
        <div><div class="msg-bubble">${esc(m.body || "")}</div>
        <div class="msg-meta">${esc(shortTime(m.created_at))}${mine && m.is_read ? " · Read" : ""}</div></div>
      </div>`;
    }).join("");
    const older = detail.has_more
      ? `<button class="btn ghost small" id="msg-older" data-before="${
           (detail.messages[0] || {}).message_id || ""}">Load earlier messages</button>`
      : "";
    box.innerHTML = (older ? `<div class="msg-older-wrap">${older}</div>` : "")
                  + (html || `<div class="msg-system">No messages yet — say hello.</div>`);
    box.scrollTop = box.scrollHeight;
    const btn = $("#msg-older");
    if (btn) btn.onclick = () => loadOlderMessages(btn.dataset.before);
  }

  // Older history is prepended, keeping the reader where they were rather than
  // jumping them to the top of the thread.
  // Starting a conversation existed in the API and had no caller. Reachability
  // is checked first: almost every profile is an imported resume with no
  // account, and offering a button that always fails is worse than none.
  async function emailCandidate(profileId){
    // The candidate has no MedHunt account — reach them by email instead.
    const card = S.providerCards.get(profileId);
    if (card && !card.is_released && !S.releasedContacts.has(profileId)){
      return toast("Reveal this candidate's contact first, then you can email them.",
                   {title:"Reveal needed", kind:"err", ms:6000});
    }
    const v = await formDialog({
      title: "Email this candidate",
      intro: "This candidate isn't on MedHunt yet, so your message reaches them by "
           + "email. Their reply comes straight to your inbox.",
      submit: "Send email",
      fields: [
        {name:"subject", label:"Subject", required:true,
         placeholder:"An opportunity that fits your background"},
        {name:"body", label:"Message", type:"textarea", required:true, wide:true,
         placeholder:"Hi — I'm recruiting for a role that looks like a strong match for your experience…"},
      ],
    });
    if (!v) return;
    try {
      await post("/api/messages/email-outreach",
                 {profile_id: profileId, subject: v.subject, body: v.body});
      toast("Your email is on its way — replies land in your inbox.", {title:"Email sent"});
    } catch(e){
      if (e.status === 402)
        toast("Reveal this candidate's contact first, then you can email them.",
              {title:"Reveal needed", kind:"err"});
      else toast(e.message || "Could not send the email.", {kind:"err"});
    }
  }
  async function messageCandidate(profileId){
    try {
      const check = await get(`/api/messages/can-message/${profileId}`);
      // No in-app account → fall back to the email bridge (cold outreach).
      if (!check.can_message) return emailCandidate(profileId);
      if (check.thread_id){
        showPage("messages");
        setTimeout(() => openThread(check.thread_id), 400);
        return;
      }
      const v = await formDialog({
        title: "Start a conversation",
        submit: "Send",
        fields: [{name:"body", label:"First message", type:"textarea", required:true,
                  wide:true,
                  placeholder:"Hi — I'm recruiting for a role that looks like a fit…"}],
      });
      if (!v) return;
      const thread = await post("/api/messages/threads",
                                {profile_id: profileId, body: v.body});
      showPage("messages");
      setTimeout(() => openThread(thread.thread_id), 400);
    } catch(e) { toast(e.message || "Could not start a conversation.", {kind:"err"}); }
  }
  // Small shim so this works before the toast system lands in the polish pass.
  async function loadOlderMessages(beforeId){
    if (!S.activeThread || !beforeId) return;
    const box = $("#msg-bubbles");
    const heightBefore = box.scrollHeight;
    try {
      const d = await get(`/api/messages/threads/${S.activeThread}?before=${beforeId}&limit=50`);
      const me = S.user && S.user.user_id;
      const older = (d.messages || []).map(m => {
        const mine = m.sender_id === me;
        if (m.kind && m.kind !== "text")
          return `<div class="msg-system"><i class="fas fa-circle-info"></i> ${esc(m.body || m.kind)}</div>`;
        return `<div class="msg-row ${mine ? "me" : "them"}">
          <div><div class="msg-bubble">${esc(m.body || "")}</div>
          <div class="msg-meta">${esc(shortTime(m.created_at))}</div></div></div>`;
      }).join("");
      const wrap = $(".msg-older-wrap");
      if (wrap){
        wrap.outerHTML = (d.has_more
          ? `<div class="msg-older-wrap"><button class="btn ghost small" id="msg-older" data-before="${
              (d.messages[0] || {}).message_id || ""}">Load earlier messages</button></div>`
          : "") + older;
        const btn = $("#msg-older");
        if (btn) btn.onclick = () => loadOlderMessages(btn.dataset.before);
      }
      box.scrollTop = box.scrollHeight - heightBefore;
    } catch(e) { /* leave what is already shown */ }
  }

  async function openThread(id, {quiet=false} = {}){
    S.activeThread = id;
    if (!quiet) $(".msg-layout").classList.add("show-conversation");
    $("#msg-placeholder").classList.add("hidden");
    $("#msg-convo-inner").classList.remove("hidden");
    if (!quiet) $("#msg-bubbles").innerHTML = loading("Loading messages...");
    const seq = ++S.threadReq;
    try {
      const d = await get(`/api/messages/threads/${id}`);
      if (seq !== S.threadReq) return;   // superseded by a newer open/refresh
      $("#msg-head-name").textContent = d.other_name || "Unknown";
      $("#msg-head-avatar").textContent = d.other_initials || "?";
      $("#msg-head-role").textContent = (d.other_role || "").replace("_"," ");
      const sel = $("#msg-stage");
      sel.innerHTML = ATS_STAGES.map(s =>
        `<option value="${s}"${d.ats_stage === s ? " selected" : ""}>${s[0].toUpperCase()+s.slice(1)}</option>`).join("");
      renderMessages(d);
      // Opening marks inbound messages read, so refresh the list + badge.
      await loadThreads({quiet:true});
    } catch(e) {
      $("#msg-bubbles").innerHTML = errorState("Could not load this conversation");
    }
  }

  async function sendMessage(){
    const input = $("#msg-input");
    const body = (input.value || "").trim();
    if (!body || !S.activeThread) return;
    input.value = ""; input.style.height = "auto";
    const threadId = S.activeThread;
    try {
      await post(`/api/messages/threads/${threadId}/messages`, {body, kind:"text", payload:{}});
      // Reflect the sent message in the list straight away. Re-fetching races
      // with list requests already in flight, which would render pre-send state.
      const t = S.threads.find(x => x.thread_id === threadId);
      if (t){
        t.last_message = body;
        t.last_sender_is_me = true;
        t.last_message_at = new Date().toISOString();
        t.unread_count = 0;
        S.threads = [t, ...S.threads.filter(x => x !== t)];   // newest first
      }
      S.threadsReq++;    // discard any list fetch issued before this send
      renderThreads();
      await openThread(threadId, {quiet:true});
    } catch(e) {
      input.value = body;   // don't lose what they typed
      toast(e.message || "The message was not sent.",
            {title:"Send failed", kind:"err"});
    }
  }

  function startMessagePolling(){
    stopMessagePolling();
    // Light polling keeps the inbox live without a websocket layer.
    S.threadPoll = setInterval(() => {
      if (!document.hidden && $("#page-messages").classList.contains("active")){
        loadThreads({quiet:true});
        if (S.activeThread) openThread(S.activeThread, {quiet:true});
      }
    }, 15000);
  }
  function stopMessagePolling(){
    if (S.threadPoll){ clearInterval(S.threadPoll); S.threadPoll = null; }
  }

  function startLivePagePolling(page){
    stopLivePagePolling();
    if (!isRecruiter() || !["analytics", "notifications"].includes(page)) return;
    S.livePagePoll = setInterval(() => {
      if (document.hidden || S.activePage !== page) return;
      if (page === "analytics") {
        const panel = $("#analytics-panel");
        if (!panel || panel.getAttribute("aria-busy") === "true" || panel.contains(document.activeElement)) return;
        loadAnalytics(reportTab,true);
      } else {
        loadNotifications(true);
        refreshNotificationBadge();
      }
    }, 30000);
  }
  function stopLivePagePolling(){
    if (S.livePagePoll){ clearInterval(S.livePagePoll); S.livePagePoll = null; }
  }

  function loadMessages(threadId){
    if (threadId) openThread(threadId);
    else loadThreads();
    startMessagePolling();
  }

  function wireMessages(){
    const form = $("#msg-composer");
    if (!form) return;
    const back = $("#msg-back");
    if (back) back.onclick = () => {
      S.activeThread = null;
      ++S.threadReq;
      $(".msg-layout").classList.remove("show-conversation");
      renderThreads();
    };
    form.addEventListener("submit", e => { e.preventDefault(); sendMessage(); });
    const input = $("#msg-input");
    input.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.shiftKey){ e.preventDefault(); sendMessage(); }
    });
    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 120) + "px";
    });
    const search = $("#msg-search");
    if (search) search.addEventListener("input", () => { S.msgFilter = search.value; renderThreads(); });
    const stage = $("#msg-stage");
    if (stage) stage.onchange = async () => {
      if (!S.activeThread) return;
      try { await patch(`/api/messages/threads/${S.activeThread}/ats`, {ats_stage: stage.value}); }
      catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
    };
  }

  // --- My applications (professional) --------------------------------------
  function appCard(a){
    const steps = (a.stages || []).map((s, i) => {
      const done = a.stage_index != null && i <= a.stage_index;
      return `<span class="app-step ${a.is_closed && i === 0 ? "closed" : done ? "done" : ""}">${esc(s)}</span>`;
    }).join("");
    const where = [a.facility, a.location].filter(Boolean).join(" · ");
    return `<div class="app-card">
      <div class="app-head">
        <h3>${esc(a.title)}</h3>
        <span class="status-pill ${a.status === "hired" ? "ok" : a.is_closed ? "no" : ""}">${esc(a.status)}</span>
        <span class="spacer"></span>
        ${!a.is_closed ? `<button class="btn small" data-withdraw="${a.application_id}">Withdraw</button>` : ""}
      </div>
      <div class="app-meta">${esc(where || "Location not listed")}
        ${a.pay_rate_max ? ` · $${Math.round(a.pay_rate_max)}/hr` : ""}
        · applied ${esc(shortTime(a.applied_at))}</div>
      ${a.is_closed ? "" : `<div class="app-steps">${steps}</div>`}
    </div>`;
  }
  async function loadApplications(){
    const box = $("#apps-body");
    box.innerHTML = loading("Loading your applications...");
    loadJobAlerts();
    loadSavedJobs();
    try {
      const d = await get("/api/applications/mine/detail");
      const n = d.items.length;
      $("#apps-sub").textContent = n
        ? `${n} application${n === 1 ? "" : "s"} · ` +
          Object.entries(d.by_status).map(([s,c]) => `${c} ${s}`).join(" · ")
        : "Where each application stands";
      box.innerHTML = n ? d.items.map(appCard).join("")
        : `<div class="match-empty"><i class="fas fa-list-check"></i><h3>No applications yet</h3>
           <p>Roles you apply to appear here, with where each one stands.</p></div>`;
      $$("#apps-body [data-withdraw]").forEach(b => b.onclick = async () => {
        if (!await confirmDialog({
          title: "Withdraw application",
          body: "The employer will see this application as withdrawn. You "
              + "can apply again while the role is open.",
          confirm: "Withdraw", danger: true})) return;
        try { await post(`/api/applications/${b.dataset.withdraw}/withdraw`, {}); loadApplications(); }
        catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
      });
    } catch(e) { box.innerHTML = errorState("Could not load your applications"); }
  }

  // Jobs the professional bookmarked — previously savable but with nowhere to
  // see them. Shown beneath the applications list on the same page.
  async function loadSavedJobs(){
    const box = $("#saved-jobs");
    if (!box) return;
    try {
      const jobs = await get("/api/applications/saved");
      (jobs || []).forEach(j => S.jobsById.set(j.job_id, j));
      box.innerHTML = (jobs && jobs.length)
        ? `<div class="section-head saved-head"><div><h2>Saved jobs</h2>
             <p>${jobs.length} role${jobs.length === 1 ? "" : "s"} you bookmarked</p></div></div>
           <div class="table-wrap"><table class="table">
             <thead><tr><th>Role</th><th>Type</th><th>Location</th><th>Pay</th><th class="th-actions"></th></tr></thead>
             <tbody>${jobs.map(j => `<tr>
               <td><div class="cell-name"><button class="linklike" data-jobview="${esc(j.job_id)}">${esc(j.title)}</button></div>
                   <div class="cell-sub">${esc(j.specialty || j.profession_type || "")}</div></td>
               <td>${j.job_type ? `<span class="badge accent">${esc(j.job_type)}</span>` : `<span class="cell-none">—</span>`}</td>
               <td>${esc([j.city, j.state_code].filter(Boolean).join(", ") || "—")}</td>
               <td>${j.pay_rate_max ? `<strong>$${Math.round(j.pay_rate_max)}/hr</strong>` : "—"}</td>
               <td class="td-actions">
                 <button class="btn small primary" data-apply="${esc(j.job_id)}">Apply</button>
                 <button class="btn small" data-unsave="${esc(j.job_id)}" title="Remove from saved"><i class="fas fa-bookmark"></i></button>
               </td>
             </tr>`).join("")}</tbody></table></div>`
        : "";   // nothing saved — stay quiet; the applications area owns the empty state
      $$("#saved-jobs [data-unsave]").forEach(b => b.onclick = async () => {
        try { await del(`/api/jobs/${b.dataset.unsave}/save`); loadSavedJobs(); loadDashboard(); }
        catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
      });
    } catch(e) {
      box.innerHTML = `<div class="inline-feedback" role="alert"><i class="fas fa-triangle-exclamation" aria-hidden="true"></i>
        Saved jobs could not load. <button type="button">Retry</button></div>`;
      box.querySelector("button").onclick = loadSavedJobs;
    }
  }

  // --- Job alerts (professional saved searches) ----------------------------
  async function loadJobAlerts(){
    const box = $("#alerts-strip");
    if (!box) return;
    try {
      const d = await get("/api/saved-searches?kind=jobs");
      S.jobAlerts = d.items || [];
      box.innerHTML = S.jobAlerts.length ? `<div class="alert-strip">${
        S.jobAlerts.map(a => `<span class="alert-chip"><b>${esc(a.name)}</b>
          ${a.new ? `<span class="new">+${a.new}</span>` : ""}
          <button class="drop" data-alert-del="${a.search_id}" title="Delete"><i class="fas fa-xmark"></i></button>
        </span>`).join("")}</div>` : "";
      $$("#alerts-strip [data-alert-del]").forEach(b => b.onclick = async () => {
        try { await del(`/api/saved-searches/${b.dataset.alertDel}`); loadJobAlerts(); }
        catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
      });
    } catch(e) {
      box.innerHTML = `<div class="inline-feedback" role="alert"><i class="fas fa-triangle-exclamation" aria-hidden="true"></i>
        Job alerts could not load. <button type="button">Retry</button></div>`;
      box.querySelector("button").onclick = loadJobAlerts;
    }
  }
  async function newJobAlert(){
    const v = await formDialog({
      title: "New job alert",
      intro: "We re-check your criteria and tell you when new roles appear.",
      submit: "Create alert",
      fields: [
        {name:"name", label:"Alert name", required:true, wide:true,
         placeholder:"ICU roles in Texas"},
        {name:"specialty", label:"Specialty", placeholder:"ICU"},
        {name:"state_code", label:"State", placeholder:"TX", max:2},
        {name:"pay_min", label:"Minimum $/hr", type:"number", step:"1"},
      ],
    });
    if (!v) return;
    const params = {};
    if (v.specialty) params.specialty = v.specialty;
    if (v.state_code) params.state_code = v.state_code.toUpperCase();
    if (v.pay_min && !isNaN(Number(v.pay_min))) params.pay_min = Number(v.pay_min);
    const name = v.name;
    try {
      const r = await post("/api/saved-searches", {name:name.trim(), kind:"jobs", params, notify:true});
      toast(`${r.matches} role${r.matches === 1 ? "" : "s"} match right now. `
            + `We'll tell you when new ones appear.`, {title:"Alert saved"});
      loadJobAlerts();
    } catch(e) { toast(e.status === 409 ? "You already have an alert with that name. Pick another."
                                        : (e.message || "The alert was not saved."),
                       {title:"Could not save alert", kind:"err"}); }
  }

  // --- Submissions (recruiter) ---------------------------------------------
  function subRow(s){
    const margin = s.margin != null
      ? `<span class="margin-pos">$${s.margin.toFixed(0)}</span>` : `<span class="cell-none">—</span>`;
    return `<tr>
      <td><div class="cell-name">${esc(s.candidate)}</div>
          <div class="cell-sub">${esc([s.profession_type, s.specialty].filter(Boolean).join(" · "))}</div></td>
      <td>${esc(s.job_title || "—")}<div class="cell-sub">${esc(s.facility || "")}</div></td>
      <td><select class="stage-select" data-sub-status="${s.submission_id}">
        ${(S.subStatuses || []).map(x => `<option value="${x}"${s.status === x ? " selected" : ""}>${x.replace("_"," ")}</option>`).join("")}
      </select></td>
      <td class="rate">${s.bill_rate ? `$${s.bill_rate.toFixed(0)}` : "—"}</td>
      <td class="rate">${s.pay_rate ? `$${s.pay_rate.toFixed(0)}` : "—"}</td>
      <td class="rate">${margin}</td>
      <td>${esc(s.submitted_by || "")}<div class="cell-sub">${esc(shortTime(s.submitted_at))}</div></td>
      <td class="td-actions"><button class="btn small" data-sub-del="${s.submission_id}"><i class="fas fa-xmark"></i></button></td>
    </tr>`;
  }
  async function loadSubmissions(){
    const box = $("#subs-body");
    box.innerHTML = loading("Loading submissions...");
    try {
      const d = await get("/api/submissions");
      S.subStatuses = d.statuses || [];
      const n = d.items.length;
      $("#subs-sub").textContent = n
        ? `${n} submission${n === 1 ? "" : "s"} · ` +
          Object.entries(d.by_status).map(([s,c]) => `${c} ${s.replace("_"," ")}`).join(" · ")
          + (d.team_size > 1 ? ` · shared across ${d.team_size} recruiters` : "")
        : "Candidates put forward to client facilities";
      box.innerHTML = n ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Candidate</th><th>Role</th><th>Status</th><th>Bill</th><th>Pay</th><th>Margin</th><th>Submitted</th><th></th></tr></thead>
          <tbody>${d.items.map(subRow).join("")}</tbody></table></div>`
        : `<div class="match-empty"><i class="fas fa-share-from-square"></i><h3>No submissions yet</h3>
           <p>Submit a candidate from a talent pool to start tracking what you've put to clients.</p></div>`;
      $$("#subs-body [data-sub-status]").forEach(sel => sel.onchange = async () => {
        try { await patch(`/api/submissions/${sel.dataset.subStatus}`, {status: sel.value}); loadSubmissions(); }
        catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
      });
      $$("#subs-body [data-sub-del]").forEach(b => b.onclick = async () => {
        if (!await confirmDialog({
          title: "Remove submission",
          body: "This drops the candidate from the client submission list. "
              + "Their profile and your notes stay in the directory.",
          confirm: "Remove", danger: true})) return;
        try { await del(`/api/submissions/${b.dataset.subDel}`); loadSubmissions(); }
        catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
      });
    } catch(e) { box.innerHTML = errorState("Could not load submissions"); }
  }
  async function submitCandidate(profileId){
    if (!S.clients) { try { S.clients = (await get("/api/clients")).items || []; } catch(e) { S.clients = []; } }
    const clientOptions = [["", "— No client / type a facility below —"],
      ...S.clients.map(c => [c.client_id, c.name + (c.location ? ` (${c.location})` : "")])];
    const v = await formDialog({
      title: "Submit to a client",
      intro: "Records what you put forward so the desk can see it and the margin "
           + "is tracked. Pick a client to fill the facility and default bill rate.",
      submit: "Submit candidate",
      fields: [
        {name:"client_id", label:"Client", type:"select", options: clientOptions, wide:true},
        {name:"facility", label:"Or facility name", wide:true, placeholder:"Genesis - Mid-America"},
        {name:"bill_rate", label:"Bill rate ($/hr)", type:"number", step:"1"},
        {name:"pay_rate", label:"Pay rate ($/hr)", type:"number", step:"1"},
        {name:"note", label:"Note", type:"textarea", hint:"optional", wide:true},
      ],
    });
    if (!v) return;
    const body = {profile_id: profileId};
    if (v.client_id) body.client_id = v.client_id;
    if (v.facility) body.facility = v.facility;
    if (v.bill_rate && !isNaN(Number(v.bill_rate))) body.bill_rate = Number(v.bill_rate);
    if (v.pay_rate && !isNaN(Number(v.pay_rate))) body.pay_rate = Number(v.pay_rate);
    if (v.note) body.note = v.note;
    try {
      await post("/api/submissions", body);
      toast("Track it on the Submissions page.", {title:"Candidate submitted"});
    } catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
  }

  // --- Clients (agency book of business) -----------------------------------
  function clientRow(c){
    const contact = [c.contact_name, c.contact_email, c.contact_phone].filter(Boolean).join(" · ");
    return `<tr class="${c.is_active ? "" : "row-muted"}">
      <td><div class="cell-name"><button class="linklike" data-client-view="${esc(c.client_id)}">${esc(c.name)}</button></div>
          ${c.placed ? `<div class="cell-sub">${c.placed} placed</div>` : ""}</td>
      <td>${c.facility_type ? `<span class="badge">${esc(c.facility_type)}</span>` : `<span class="cell-none">—</span>`}</td>
      <td>${esc(c.location || "—")}</td>
      <td class="cell-sub">${esc(contact || "—")}</td>
      <td>${c.default_bill_rate ? `<strong>$${Math.round(c.default_bill_rate)}/hr</strong>` : "—"}</td>
      <td>${c.submissions || 0}</td>
      <td class="td-actions">
        <button class="btn small" data-client-edit="${esc(c.client_id)}" title="Edit"><i class="fas fa-pen"></i></button>
        <button class="btn small" data-client-del="${esc(c.client_id)}" title="Delete"><i class="fas fa-xmark"></i></button>
      </td>
    </tr>`;
  }
  async function loadClients(){
    const box = $("#clients-body");
    box.innerHTML = loading("Loading clients...");
    try {
      const d = await get("/api/clients");
      S.clients = d.items || [];
      const n = S.clients.length;
      $("#clients-sub").textContent = n ? `${n} client${n === 1 ? "" : "s"}` : "Facilities you place candidates into";
      box.innerHTML = n
        ? `<div class="table-wrap"><table class="table">
            <thead><tr><th>Client</th><th>Type</th><th>Location</th><th>Contact</th><th>Bill rate</th><th>Subs</th><th class="th-actions"></th></tr></thead>
            <tbody>${S.clients.map(clientRow).join("")}</tbody></table></div>`
        : `<div class="match-empty"><i class="fas fa-hospital"></i><h3>No clients yet</h3>
           <p>Add the hospitals and facilities you place candidates into, so submissions link to a real client instead of a typed name.</p>
           <button class="btn primary" id="client-empty-new"><i class="fas fa-plus"></i>Add your first client</button></div>`;
      const en = $("#client-empty-new");
      if (en) en.onclick = () => newClient();
      $$("#clients-body [data-client-view]").forEach(b => b.onclick = () => openClient(b.dataset.clientView));
      $$("#clients-body [data-client-edit]").forEach(b => b.onclick = () => editClient(b.dataset.clientEdit));
      $$("#clients-body [data-client-del]").forEach(b => b.onclick = () => deleteClient(b.dataset.clientDel));
    } catch(e) { box.innerHTML = errorState("Could not load clients"); }
  }
  function clientFields(c = {}){
    return [
      {name:"name", label:"Client name", required:true, wide:true, value:c.name || "", placeholder:"St. David's Medical Center"},
      {name:"facility_type", label:"Type", value:c.facility_type || "", placeholder:"Hospital, SNF, Clinic…"},
      {name:"city", label:"City", value:c.city || ""},
      {name:"state_code", label:"State", value:c.state_code || "", max:2},
      {name:"default_bill_rate", label:"Default bill rate ($/hr)", type:"number", step:"1", value:c.default_bill_rate ?? ""},
      {name:"website_url", label:"Website", value:c.website_url || "", placeholder:"https://…"},
      {name:"contact_name", label:"Contact name", value:c.contact_name || ""},
      {name:"contact_email", label:"Contact email", type:"email", value:c.contact_email || ""},
      {name:"contact_phone", label:"Contact phone", value:c.contact_phone || ""},
      {name:"notes", label:"Notes", type:"textarea", wide:true, value:c.notes || ""},
    ];
  }
  function clientBody(v){
    const br = parseFloat(v.default_bill_rate);
    return {
      name: v.name,
      facility_type: v.facility_type || null,
      city: v.city || null,
      state_code: v.state_code ? v.state_code.toUpperCase() : null,
      website_url: v.website_url || null,
      contact_name: v.contact_name || null,
      contact_email: v.contact_email || null,
      contact_phone: v.contact_phone || null,
      notes: v.notes || null,
      default_bill_rate: isNaN(br) ? null : br,
    };
  }
  async function newClient(){
    const v = await formDialog({title:"New client", submit:"Add client", fields: clientFields()});
    if (!v) return;
    try { await post("/api/clients", clientBody(v)); toast("Client added.", {title:"Saved"});
          S.clients = null; loadClients(); }
    catch(e) { toast(e.message, {title:"Could not add client", kind:"err"}); }
  }
  async function editClient(id){
    const c = (S.clients || []).find(x => x.client_id === id);
    const v = await formDialog({title:"Edit client", submit:"Save changes", fields: clientFields(c || {})});
    if (!v) return;
    try { await patch(`/api/clients/${id}`, clientBody(v)); toast("Client updated.", {title:"Saved"});
          S.clients = null; loadClients(); }
    catch(e) { toast(e.message, {title:"Could not save", kind:"err"}); }
  }
  async function deleteClient(id){
    const c = (S.clients || []).find(x => x.client_id === id);
    if (!await confirmDialog({
      title: "Delete client",
      body: `"${(c && c.name) || "This client"}" will be removed. Submissions already sent keep their facility name.`,
      confirm: "Delete", danger: true})) return;
    try { await del(`/api/clients/${id}`); S.clients = null; loadClients(); }
    catch(e) { toast(e.message || "That did not work.", {kind:"err"}); }
  }
  async function openClient(id){
    const box = $("#clients-body");
    box.innerHTML = loading("Loading client...");
    try {
      const d = await get(`/api/clients/${id}`);
      const c = d.client, subs = d.submissions || [];
      box.innerHTML = `
        <div class="pool-detail-head">
          <button class="btn ghost" id="client-back"><i class="fas fa-arrow-left"></i>All clients</button>
          <h2>${esc(c.name)}</h2><div class="spacer"></div>
          <button class="btn" id="client-edit-detail"><i class="fas fa-pen"></i>Edit</button>
        </div>
        <div class="profile-panel"><div class="profile-grid">
          ${fieldRow("Type", c.facility_type)}
          ${fieldRow("Location", c.location)}
          ${fieldRow("Default bill rate", c.default_bill_rate ? `$${Math.round(c.default_bill_rate)}/hr` : "")}
          ${fieldRow("Contact", c.contact_name)}
          ${fieldRow("Email", c.contact_email)}
          ${fieldRow("Phone", c.contact_phone)}
          ${fieldRow("Website", c.website_url)}
          ${fieldRow("Submissions", String(c.submissions || 0))}
        </div>${c.notes ? `<p class="muted" style="margin-top:12px">${esc(c.notes)}</p>` : ""}</div>
        <div class="an-section"><h2>Submissions to this client</h2>${
          subs.length ? `<div class="table-wrap"><table class="table">
            <thead><tr><th>Candidate</th><th>Status</th><th>Bill</th><th>Pay</th><th>Margin</th></tr></thead>
            <tbody>${subs.map(s => `<tr>
              <td>${esc(s.candidate)}</td>
              <td><span class="badge">${esc(s.status.replace("_", " "))}</span></td>
              <td>${s.bill_rate ? `$${Math.round(s.bill_rate)}` : "—"}</td>
              <td>${s.pay_rate ? `$${Math.round(s.pay_rate)}` : "—"}</td>
              <td>${s.margin != null ? `<span class="margin-pos">$${Math.round(s.margin)}</span>` : "—"}</td>
            </tr>`).join("")}</tbody></table></div>`
          : `<p class="muted" style="font-size:13px">No submissions to this client yet.</p>`}</div>`;
      $("#client-back").onclick = loadClients;
      $("#client-edit-detail").onclick = () => editClient(id);
    } catch(e) { box.innerHTML = errorState("Could not load this client"); }
  }

  // --- Placements (submissions that reached "placed") ----------------------
  async function loadPlacements(){
    const box = $("#placements-body");
    box.innerHTML = loading("Loading placements...");
    try {
      const d = await get("/api/submissions?status=placed");
      const items = d.items || [];
      const totalMargin = items.reduce((a, s) => a + (s.margin || 0), 0);
      $("#placements-sub").textContent = items.length
        ? `${items.length} placement${items.length === 1 ? "" : "s"}`
          + (totalMargin ? ` · $${Math.round(totalMargin)}/hr total margin` : "")
        : "Candidates placed with clients";
      box.innerHTML = items.length
        ? `<div class="table-wrap"><table class="table">
            <thead><tr><th>Candidate</th><th>Client</th><th>Bill</th><th>Pay</th><th>Margin</th><th>Placed</th></tr></thead>
            <tbody>${items.map(s => `<tr>
              <td><div class="cell-name">${esc(s.candidate)}</div>
                  <div class="cell-sub">${esc([s.profession_type, s.specialty].filter(Boolean).join(" · "))}</div></td>
              <td>${esc(s.facility || "—")}</td>
              <td>${s.bill_rate ? `$${Math.round(s.bill_rate)}/hr` : "—"}</td>
              <td>${s.pay_rate ? `$${Math.round(s.pay_rate)}/hr` : "—"}</td>
              <td>${s.margin != null ? `<span class="margin-pos">$${Math.round(s.margin)}/hr</span>` : "—"}</td>
              <td>${esc(shortTime(s.status_updated_at || s.submitted_at))}</td>
            </tr>`).join("")}</tbody></table></div>`
        : `<div class="match-empty"><i class="fas fa-user-check"></i><h3>No placements yet</h3>
           <p>When a submission reaches the <b>placed</b> stage it appears here with its realized margin. Move a submission to "placed" on the Submissions page.</p></div>`;
    } catch(e) { box.innerHTML = errorState("Could not load placements"); }
  }

  // --- Privacy (professional) ----------------------------------------------
  async function loadPrivacy(){
    const box = $("#profile-privacy");
    if (!box) return;
    let html = "";
    // Directory privacy applies only to professionals (recruiters aren't listed).
    if (!isRecruiter()){
      try {
        const p = await get("/api/privacy/me/status");
        if (p.has_profile){
          html += `<div class="privacy-wrap">
            <h3>Your privacy</h3>
            <p>Recruiters can search this directory, but your name and contact details
               stay hidden until one deliberately releases your profile — which is
               recorded.${p.times_contact_released
                 ? ` Your details have been released <b>${p.times_contact_released}</b> time${p.times_contact_released === 1 ? "" : "s"}.`
                 : " Nobody has released your details yet."}</p>
            <div class="privacy-actions">
              <span class="privacy-state ${p.listed ? "on" : "off"}">${p.listed ? "Listed in the directory" : "Not listed"}</span>
              <span class="spacer"></span>
              <button class="btn ghost small" id="privacy-export"><i class="fas fa-download"></i>Download my data</button>
              ${p.listed
                ? `<button class="btn danger small" id="privacy-delist"><i class="fas fa-eye-slash"></i>Remove me from the directory</button>`
                : `<button class="btn small" id="privacy-relist"><i class="fas fa-eye"></i>List me again</button>`}
            </div>
          </div>`;
        }
      } catch(e) { /* skip the directory section if status can't load */ }
    }
    // Deleting the account is available to everyone.
    html += `<div class="privacy-wrap danger-zone">
      <h3>Delete account</h3>
      <p>Permanently close your account and erase your personal details — your
         profile, contact information and resume. This cannot be undone.</p>
      <div class="privacy-actions"><span class="spacer"></span>
        <button class="btn danger small" id="account-delete"><i class="fas fa-trash"></i>Delete my account</button>
      </div>
    </div>`;
    box.innerHTML = html;

    const ex = $("#privacy-export");
    if (ex) ex.onclick = exportMyData;
    const dl = $("#privacy-delist");
    if (dl) dl.onclick = async () => {
      if (!await confirmDialog({
        title: "Remove yourself from the directory",
        body: "Your email, phone and resume are erased and "
            + "recruiters stop seeing you in search. Your account stays open — "
            + "you can list yourself again later.",
        confirm: "Erase my details", danger: true})) return;
      try { const r = await post("/api/privacy/me/delist", {});
            toast(r.message, {title:"Removed from the directory", ms:7000});
            loadPrivacy(); loadProfile(); }
      catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
    };
    const rl = $("#privacy-relist");
    if (rl) rl.onclick = async () => {
      try { const r = await post("/api/privacy/me/relist", {});
            toast(r.message, {title:"Back in the directory", ms:7000});
            loadPrivacy(); loadProfile(); }
      catch(e) { toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
    };
    const ad = $("#account-delete");
    if (ad) ad.onclick = deleteAccount;
  }
  async function deleteAccount(){
    const v = await formDialog({
      title: "Delete your account",
      intro: "This permanently closes your account and erases your personal "
           + "details. It cannot be undone. Enter your password to confirm.",
      submit: "Delete my account",
      fields: [{name:"password", label:"Your password", type:"password",
                required:true, wide:true, placeholder:"Confirm with your password"}],
    });
    if (!v) return;
    try {
      await post("/api/privacy/me/delete", {password: v.password});
      toast("Your account has been deleted.", {title:"Account closed", ms:3000});
      setTimeout(() => { setToken(""); setRefresh(""); location.href = "/"; }, 1400);
    } catch(e) {
      toast(e.status === 400 ? "That password is incorrect." : (e.message || "That did not work."),
            {title:"Could not delete account", kind:"err"});
    }
  }
  async function exportMyData(){
    try {
      const data = await get("/api/privacy/me/export");
      const blob = new Blob([JSON.stringify(data, null, 2)], {type:"application/json"});
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "my-medhunt-data.json";
      document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
    } catch(e) { toast(e.message || "The export did not run.",
                       {title:"Export failed", kind:"err"}); }
  }

  // --- Credits -------------------------------------------------------------
  const ACTION_LABELS = {reveal_contact:"Reveal a candidate's contact"};
  async function refreshCredits(){
    if (!token()) return;
    // Credits pay for revealing candidate contacts — a recruiter-only action.
    // A healthcare professional has no use for a balance, so hide it entirely.
    if (!isRecruiter()){
      const chip = $("#credit-chip");
      if (chip) chip.classList.add("hidden");
      return;
    }
    try {
      const c = await get("/api/credits");
      S.credits = c;
      const chip = $("#credit-chip"), bal = $("#credit-balance");
      if (!chip || !bal) return;
      chip.classList.toggle("hidden", !c.enabled);
      bal.textContent = c.balance;
      chip.classList.toggle("low", c.balance <= 5);
      chip.title = c.balance <= 5
        ? `Only ${c.balance} credits left` : `${c.balance} credits remaining`;
    } catch(e) { /* the chip is informational — never block the app for it */ }
  }
  async function loadCredits(){
    const box = $("#credits-body");
    box.innerHTML = loading("Loading credits...");
    try {
      const [c, txns, usage, packs] = await Promise.all([
        get("/api/credits"), get("/api/credits/transactions?limit=40"),
        get("/api/credits/usage"),
        get("/api/credits/packs").catch(() => ({enabled:false, packs:[]}))]);
      S.credits = c;
      $("#credits-sub").textContent = c.enabled
        ? `${c.lifetime_spent} spent of ${c.lifetime_granted} granted`
        : "Credits are currently switched off — nothing is being charged.";
      const money = cents => `$${Math.round(cents / 100)}`;
      const packSection = `
        <div class="an-section"><h2>Buy credits</h2>
          ${packs.enabled && packs.packs.length
            ? `<div class="pack-grid">${packs.packs.map(p => `
                <div class="pack-card">
                  <div class="pack-label">${esc(p.label)}</div>
                  <div class="pack-credits"><b>${p.credits}</b><span>credits</span></div>
                  <div class="pack-price">${money(p.price_cents)}</div>
                  <div class="pack-unit">$${(p.price_cents / 100 / p.credits).toFixed(2)} / credit</div>
                  <button class="btn primary full" data-buy="${esc(p.pack_id)}">Buy</button>
                </div>`).join("")}</div>
              <p class="merge-hint">Secure checkout by Stripe. Credits land in your balance the moment payment completes.</p>`
            : `<p class="muted" style="font-size:13px">Self-service purchasing isn't switched on yet — ask your administrator to top up your balance for now.</p>`}
        </div>`;
      box.innerHTML = `
        <div class="credit-hero"><b>${c.balance}</b><span>credits remaining</span></div>
        ${packSection}
        <div class="an-section"><h2>What things cost</h2>
          <div class="pipe-card">${Object.entries(c.costs).map(([a,n]) =>
            `<div class="price-row"><span>${esc(ACTION_LABELS[a] || a)}</span>
             ${n ? `<b>${n} credit${n === 1 ? "" : "s"}</b>` : `<span class="price-free">free</span>`}</div>`).join("")}</div>
          <p class="merge-hint">One credit per candidate, charged when you reveal their contact. Revealing them again, emailing them and viewing their resume are all free.</p>
        </div>
        <div class="an-section"><h2>Where they went</h2>
          ${usage.by_action.length
            ? `<div class="an-grid">${usage.by_action.map(u =>
                `<div class="an-stat"><b>${u.credits}</b><span>${esc(ACTION_LABELS[u.action] || u.action)}</span>
                 <small>${u.count} action${u.count === 1 ? "" : "s"}</small></div>`).join("")}</div>`
            : `<p class="muted" style="font-size:13px">Nothing spent yet.</p>`}
        </div>
        <div class="an-section"><h2>History</h2>
          ${txns.items.length ? `<div class="table-wrap"><table class="table">
            <thead><tr><th>When</th><th>What</th><th>Change</th><th>Balance</th></tr></thead>
            <tbody>${txns.items.map(t => `<tr>
              <td>${esc(shortTime(t.created_at))}</td>
              <td>${esc(ACTION_LABELS[t.action] || t.note || t.reason)}</td>
              <td class="txn-delta ${t.delta < 0 ? "neg" : "pos"}">${t.delta > 0 ? "+" : ""}${t.delta}</td>
              <td>${t.balance_after}</td></tr>`).join("")}</tbody></table></div>`
            : `<p class="muted" style="font-size:13px">No transactions yet.</p>`}
        </div>`;
      $$("#credits-body [data-buy]").forEach(b => b.onclick = () => buyCredits(b.dataset.buy, b));
    } catch(e) { box.innerHTML = errorState("Could not load credits"); }
  }
  async function buyCredits(packId, btn){
    if (btn){ btn.disabled = true; btn.textContent = "Starting…"; }
    try {
      const r = await post("/api/credits/checkout", {pack_id: packId});
      if (r.url) { location.href = r.url; return; }   // hand off to Stripe
      throw new Error("No checkout URL");
    } catch(e) {
      if (btn){ btn.disabled = false; btn.textContent = "Buy"; }
      toast(e.status === 503 ? "Purchasing isn't set up yet — ask your administrator to top you up."
          : (e.message || "Could not start checkout."), {title:"Checkout unavailable", kind:"err"});
    }
  }
  // Stripe redirects back with ?purchase=success|cancel after checkout.
  function handlePurchaseReturn(){
    const params = new URLSearchParams(location.search);
    const purchase = params.get("purchase");
    if (!purchase) return;
    if (purchase === "success"){
      toast("Payment received — your credits will appear here in a moment.",
            {title:"Thanks for your purchase", ms:7000});
      // The webhook grants a beat after the redirect; refresh once it's landed.
      setTimeout(() => { refreshCredits();
        if ($("#page-credits").classList.contains("active")) loadCredits(); }, 2500);
    } else if (purchase === "cancel"){
      toast("Checkout cancelled — no charge was made.", {kind:"info"});
    }
    params.delete("purchase");   // don't re-toast on refresh
    const qs = params.toString();
    history.replaceState({}, "", location.pathname + (qs ? "?" + qs : ""));
  }

  // --- Outreach ------------------------------------------------------------
  const mail = {seq:0, tab:"campaigns", campaigns:[], fields:[], enabled:false, sending:new Set()};
  const mailQueued = c => Math.max(0,c.total - c.skipped - c.failed - c.sent);
  const mailStatus = c => !mailQueued(c) ? (c.sent ? "Complete" : c.failed ? "Failed" : "No recipients") :
    c.status === "sending" || c.sent || c.failed ? "Partial" : "Draft";
  const mailRate = c => c.sent ? +(100*c.opened/c.sent).toFixed(1)+"%" : "—";
  function mailBadge(c){
    const state = mailStatus(c);
    return `<span class="contact-tag ${state==="Complete"?"mint":state==="Partial" || state==="Failed"?"amber":""}">${state}</span>`;
  }
  function contactSearch(id,placeholder){
    return `<label class="tp-search"><i class="fas fa-magnifying-glass"></i>
      <input type="search" id="${id}" placeholder="${placeholder}" aria-label="${placeholder}"></label>`;
  }
  function mailRow(c){
    const created = c.created_at ? new Date(c.created_at).toLocaleDateString([], {month:"short",day:"numeric",year:"numeric"}) : "";
    return `<button class="mail-line" data-camp="${esc(c.campaign_id)}">
      <span class="mail-name"><strong>${esc(c.name)}</strong><small>Created ${esc(created)} · ${c.total.toLocaleString()} recipients${c.failed ? ` <span class="mail-warning">· ${c.failed} failed</span>` : ""}</small></span>
      ${mailBadge(c)}
      <span data-label="Sent">${c.sent.toLocaleString()}</span>
      <span class="mail-rate" data-label="Open rate">${mailRate(c)}
        <span><i style="width:${Math.min(100,100*c.opened/(c.sent || 1))}%"></i></span></span>
      <span data-label="Replies">${c.replied.toLocaleString()}</span>
      <i class="fas fa-chevron-right" aria-hidden="true"></i></button>`;
  }
  function mailTemplate(t,i,starter){
    return `<article class="work-card mail-template">
      <div><span class="work-icon"><i class="fas fa-${starter?["handshake","suitcase","clock","map-location-dot","rotate"][i]:"envelope-open-text"}"></i></span>
      <h3>${esc(t.name)}</h3></div>
      <strong>${esc(t.subject)}</strong><p>${esc(starter ? t.desc : t.body)}</p>
      <footer>${starter ? `<button class="tp-btn" data-starter="${i}">Customize <i class="fas fa-arrow-right"></i></button>` :
          `<button class="tp-btn" data-use="${i}"><i class="far fa-paper-plane"></i>Use template</button>
           <button class="tp-btn" data-copy="${i}" aria-label="View or copy ${esc(t.name)}" title="View or copy"><i class="far fa-copy"></i></button>
           <button class="tp-btn" data-remove="${i}" aria-label="Delete ${esc(t.name)}" title="Delete"><i class="far fa-trash-can"></i></button>`}
      </footer></article>`;
  }
  function mailTabs(tab){
    mail.tab = tab;
    const isList = tab === "campaigns", starter = tab === "starters";
    const items = isList ? mail.campaigns : starter ? BUILTIN_TEMPLATES : S.templates;
    const panel = $("#mail-panel");
    $$("#mail-nav button").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.mailTab===tab)));
    const toolbar = `<div class="mail-bar"><h2 id="mail-count" aria-live="polite"></h2>
      ${contactSearch("mail-search",isList?"Search campaigns or subjects":"Search templates")}
      ${isList ? `<select id="mail-state" aria-label="Campaign status"><option value="">All statuses</option>
        ${["Draft","Partial","Complete","Failed","No recipients"].map(s=>`<option>${s}</option>`).join("")}</select>` : ""}
    </div>`;
    if (!items.length){
      panel.innerHTML = isList && S.templates.length ?
        poolEmpty("paper-plane","Create your first campaign","Choose a talent pool and review eligible recipients before sending.","mail-build","New campaign") :
        poolEmpty("envelope-open-text",isList?"Start your first campaign":"No saved templates","Write a new email template or customize one of the starters.","mail-start","Browse starters");
      return;
    }
    panel.innerHTML = (isList ? `<div class="work-card">${toolbar}
      <div class="mail-line mail-labels" aria-hidden="true"><span>Campaign</span><span>Status</span><span>Sent</span><span>Open rate</span><span>Replies</span></div>
      <div id="mail-items">${items.map(mailRow).join("")}</div>` :
      `<div>${toolbar}<div class="mail-grid" id="mail-items">${items.map((t,i)=>mailTemplate(t,i,starter)).join("")}</div>`) +
      `<div id="mail-none" hidden>${poolEmpty("magnifying-glass","No matches","Try another search or clear your filters.","mail-clear","Clear filters")}</div></div>`;
    const input = $("#mail-search"), state = $("#mail-state"), rows = [...$("#mail-items").children];
    function filter(){
      const q = input.value.trim().toLowerCase();
      let n = 0;
      items.forEach((item,i)=>{
        rows[i].hidden = !(item.name+" "+item.subject).toLowerCase().includes(q) ||
          !!(state?.value && state.value !== mailStatus(item));
        if (!rows[i].hidden) n++;
      });
      $("#mail-none").hidden = !!n;
      if (isList) $(".mail-labels").hidden = !n;
      $("#mail-count").textContent = n+" "+(isList?"campaign":starter?"starter":"template")+(n===1?"":"s");
    }
    input.oninput = filter;
    if (state) state.onchange = filter;
    $("#mail-clear").onclick = ()=>{input.value=""; if(state) state.value="";filter();input.focus();};
    filter();
  }
  async function loadOutreach(tab=mail.tab){
    const seq = ++mail.seq, box = $("#outreach-body");
    $("#outreach-banner").replaceChildren();
    $("#tmpl-new").disabled = $("#camp-new").disabled = true;
    box.innerHTML = loading("Loading outreach…");
    try {
      const [camps,templates] = await Promise.all([get("/api/outreach/campaigns"),get("/api/outreach/templates")]);
      if (seq !== mail.seq || S.activePage !== "outreach") return;
      S.templates = templates.items || [];
      mail.fields = templates.merge_fields || [];
      mail.campaigns = camps.items || [];
      mail.enabled = !!camps.email_configured;
      $("#tmpl-new").disabled = $("#camp-new").disabled = false;
      if (!mail.enabled) $("#outreach-banner").innerHTML = `<div class="mail-note"><i class="fas fa-circle-info"></i>
        <span><b>Preview only.</b> Ask your administrator to connect an email provider before sending campaigns.</span></div>`;
      const sum = key=>mail.campaigns.reduce((n,c)=>n+c[key],0);
      box.innerHTML = workMetrics([["Emails sent",sum("sent"),"paper-plane"],["Open rate",mailRate({sent:sum("sent"),opened:sum("opened")}),"envelope-open"],
          ["Recorded replies",sum("replied"),"reply"],["Queued emails",mail.campaigns.reduce((n,c)=>n+mailQueued(c),0),"clock"]]) +
        `<nav class="work-tabs" id="mail-nav" aria-label="Outreach sections">
          <button data-mail-tab="campaigns"><i class="fas fa-paper-plane"></i>Campaigns</button>
          <button data-mail-tab="saved"><i class="far fa-file-lines"></i>My templates <b>${S.templates.length}</b></button>
          <button data-mail-tab="starters"><i class="fas fa-wand-magic-sparkles"></i>Starter library</button>
        </nav><div id="mail-panel"></div>`;
      box.onclick = async e=>{
        const b = e.target.closest("button");
        if (!b || b.disabled) return;
        const d = b.dataset;
        if (d.mailTab) mailTabs(d.mailTab);
        if (d.camp) openCampaign(d.camp);
        if (b.id==="mail-start") mailTabs("starters");
        if (b.id==="mail-build") newCampaign();
        if (d.use!=null) newCampaign(S.templates[d.use]);
        if (d.starter!=null) newTemplate(BUILTIN_TEMPLATES[d.starter]);
        if (d.copy!=null) newTemplate(S.templates[d.copy]);
        if (d.remove!=null){
          const t = S.templates[d.remove];
          if (!await confirmDialog({title:"Delete template?",body:`Remove “${t.name}” from your templates? Existing campaigns keep their messages.`,danger:true,confirm:"Delete template"})) return;
          try {await del("/api/outreach/templates/"+encodeURIComponent(t.template_id));loadOutreach("saved");}
          catch(err){toast(err.message,{title:"Could not delete template",kind:"err"});}
        }
      };
      mailTabs(tab);
    } catch(err){
      if (seq!==mail.seq) return;
      box.innerHTML = workError("Couldn’t load outreach.");
      box.onclick = e=>{if (e.target.closest("[data-work-retry]")) loadOutreach(tab);};
    }
  }

  // Built-in starter templates recruiters can drop in and tweak. Merge fields
  // ({{first_name}}, {{specialty}}, {{city}}, {{state_code}}, {{years_experience}},
  // {{profession_type}}) are filled per recipient when a campaign sends.
  const BUILTIN_TEMPLATES = [
    {name: "First-touch intro",
     desc: "Warm opener for a candidate you've just sourced.",
     subject: "{{specialty}} roles near {{city}}",
     body: ["Hi {{first_name}},", "",
       "I'm a healthcare recruiter working with facilities near {{city}}, {{state_code}}, "
       + "and your {{specialty}} background stood out. With {{years_experience}} years in, "
       + "you'd be a strong fit for a few roles I'm filling right now.", "",
       "Open to a quick chat this week to hear the details?", "",
       "Best,"].join("\n")},
    {name: "Travel contract offer",
     desc: "Pitch a specific travel assignment with pay.",
     subject: "13-week {{specialty}} travel contract — great pay",
     body: ["Hi {{first_name}},", "",
       "I have a 13-week {{specialty}} travel contract opening up near {{city}} with "
       + "competitive weekly pay plus a housing stipend. Given your experience, I can "
       + "likely fast-track you.", "",
       "Want me to send the full pay package and details?", "",
       "Thanks,"].join("\n")},
    {name: "Gentle follow-up",
     desc: "Second touch when your first note went quiet.",
     subject: "Following up — {{specialty}} roles",
     body: ["Hi {{first_name}},", "",
       "Just floating this back to the top of your inbox. I'm still working on {{specialty}} "
       + "roles near {{city}} and would love to share what's open.", "",
       "Even if the timing isn't right now, happy to keep you posted on the best ones.", "",
       "Best,"].join("\n")},
    {name: "Compact / multi-state",
     desc: "For clinicians who can work across states.",
     subject: "Multi-state {{specialty}} opportunities",
     body: ["Hi {{first_name}},", "",
       "If you hold a compact license, I have {{specialty}} roles across several states — "
       + "including some well beyond {{city}} — with quick starts and strong pay.", "",
       "Would you like me to line up options that match where you'd want to go next?", "",
       "Thanks,"].join("\n")},
    {name: "Re-engage past candidate",
     desc: "Reconnect with someone you spoke to before.",
     subject: "New {{specialty}} openings since we last talked",
     body: ["Hi {{first_name}},", "",
       "It's been a while! Some new {{specialty}} roles near {{city}} just landed on my "
       + "desk, and I immediately thought of you.", "",
       "Are you open to hearing what's changed? Even a quick catch-up would be great.", "",
       "Best,"].join("\n")},
  ];
  function mailDialog(title,content,submit,save){
    const root = $("#modal-root");
    root.innerHTML = `<div class="modal"><div class="modal-card mail-dialog" role="dialog" aria-modal="true" aria-labelledby="mail-heading">
      <div class="modal-head"><strong id="mail-heading">${esc(title)}</strong>
        <button type="button" class="icon-btn" data-close-modal aria-label="Close"><i class="fas fa-xmark"></i></button></div>
      <form id="mail-form"><div class="dlg-body">${content}<div role="alert" class="dlg-error"></div></div>
        <div class="dlg-foot"><button type="button" class="tp-btn" data-close-modal>${submit?"Cancel":"Close"}</button>
          ${submit?`<button type="submit" class="tp-btn tp-primary">${esc(submit)}</button>`:""}</div>
      </form></div></div>`;
    const form = $("#mail-form");
    const dialog = $(".mail-dialog",root);
    dialog.onkeydown = e=>{
      if (e.key==="Escape") root.replaceChildren();
      if (e.key==="Tab"){
        const focusable=$("button:enabled,input,select,textarea",dialog);
        const edge=e.shiftKey?focusable[0]:focusable.at(-1);
        if (e.target===edge){
          e.preventDefault();
          (e.shiftKey?focusable.at(-1):focusable[0]).focus();
        }
      }
    };
    form.onsubmit = async e=>{
      e.preventDefault();
      const b = form.querySelector('[type="submit"]');
      if (!b || b.disabled) return;
      b.disabled = true;
      const data = Object.fromEntries(new FormData(form));
      try {
        if (Object.values(data).some(v=>!v.trim())) throw new Error("Fill in all fields.");
        await save(data);
        if (form.isConnected) root.replaceChildren();
      } catch(err) {
        if (form.isConnected) $(".dlg-error",form).textContent = err.message || "Please try again.";
        else toast(err.message,{kind:"err"});
      } finally {b.disabled = false;}
    };
    (form.querySelector("input,textarea,select") || root.querySelector("button")).focus();
  }
  function newTemplate(t){
    mailDialog(t?.template_id?"Copy template":t?"Customize starter":"New email template",`
      <label>Template name<input required name="name" class="input" maxlength="120" placeholder="Travel nurse introduction" value="${esc(t?.template_id?("Copy of "+t.name).slice(0,120):t?.name||"")}"></label>
      <label>Subject line<input required name="subject" maxlength="300" class="input" value="${esc(t?.subject || "{{specialty}} roles near {{city}}")}"></label>
      <label>Message<textarea required name="body" rows="7" class="input">${esc(t?.body || "Hi {{first_name}},\n\nI’m recruiting for {{specialty}} roles near {{city}}. Would you be open to a quick conversation this week?")}</textarea></label>
      ${mail.fields.length?`<div class="mail-fields">Insert a field into the subject or message<div>${mail.fields.map(f=>
        `<button type="button" data-field="${esc(f)}">${esc(f.replaceAll("_"," "))}</button>`).join("")}</div></div>`:""}`,
      "Save template",async data=>{
        await post("/api/outreach/templates", data);
        toast("Your template is ready.",{title:"Template saved"});
        loadOutreach("saved");
      });
    const form = $("#mail-form");
    let editor = form.elements.body;
    for (const field of [editor,form.elements.subject]) field.onfocus = ()=>{editor = field;};
    form.querySelectorAll("[data-field]").forEach(b=>b.onclick=()=>{
      editor.setRangeText("{{"+b.dataset.field+"}}",editor.selectionStart,editor.selectionEnd,"end");
      editor.focus();
    });
  }
  async function newCampaign(template){
    if (!S.templates.length){
      mailTabs("starters");
      return toast("Save a template to start a campaign.",{kind:"info"});
    }
    const trigger = $("#camp-new");
    if (trigger.disabled) return;
    trigger.disabled = true;
    const seq = mail.seq;
    try {
      const data = await get("/api/pools");
      if (seq!==mail.seq || S.activePage!=="outreach" || $("#modal-root .modal")) return;
      const pools = (data.items || []).filter(p=>p.owner_user_id===S.user.user_id && p.member_count>0);
      if (!pools.length){
        if (await confirmDialog({title:"Choose an audience",body:"Campaigns need a talent pool you own with at least one candidate.",confirm:"Open Talent Pools"})) showPage("pools");
        return;
      }
      mailDialog("New campaign",`
        <label>Campaign name<input class="input" name="name" required maxlength="150" placeholder="Austin ICU outreach"></label>
        <label>Talent pool<select class="input" name="pool_id">${pools.map(p=>`<option value="${esc(p.pool_id)}">${esc(p.name)} (${p.member_count})</option>`).join("")}</select></label>
        <label>Template<select class="input" name="template_id">${S.templates.map(t=>`<option value="${esc(t.template_id)}" ${t===template?"selected":""}>${esc(t.name)}</option>`).join("")}</select></label>
        <div class="mail-paper"></div><p>Only released contacts with an email address who haven’t opted out are eligible. You’ll review the campaign before sending.</p>`,
        "Create draft", async data=>{
          const r = await post("/api/outreach/campaigns",data);
          await loadOutreach("campaigns");
          if (S.activePage==="outreach" && $("#mail-form")===form) openCampaign(r.campaign_id);
        });
      const form = $("#mail-form"), controls = form.elements;
      let suggested = "";
      form.onchange = ()=>{
        const t = S.templates[controls.template_id.selectedIndex];
        const next = (pools[controls.pool_id.selectedIndex].name+" — "+t.name).slice(0,150);
        if (!controls.namedItem("name").value || controls.namedItem("name").value===suggested) controls.namedItem("name").value=next;
        suggested = next;
        $(".mail-paper",form).innerHTML = `<b>${esc(t.subject)}</b><p>${esc(t.body)}</p>`;
      };
      form.onchange();
    } catch(err){toast(err.message,{title:"Could not load talent pools",kind:"err"});}
    finally {if (seq===mail.seq) trigger.disabled=false;}
  }
  async function openCampaign(id){
    const seq = ++mail.seq;
    try {
      const d = await get("/api/outreach/campaigns/"+encodeURIComponent(id)+"?limit=1");
      if (seq!==mail.seq || S.activePage!=="outreach" || $("#modal-root .modal")) return;
      const queued = mailQueued(d);
      const reasons = Object.entries(d.skip_reasons || {}).map(([reason,n])=>`<li>${esc(reason)} <b>${n}</b></li>`).join("");
      const ready = queued && mail.enabled && !mail.sending.has(id);
      mailDialog("Campaign details",`<div class="mail-summary"><h3>${esc(d.name)}</h3>${mailBadge(d)}</div>
        <dl>${[["Recipients",d.total],["Queued",queued],["Sent",d.sent],["Opened",d.opened],["Replies",d.replied],["Skipped",d.skipped],["Failed",d.failed],["Open rate",mailRate(d)]]
          .map(([label,v])=>`<div><dt>${label}</dt><dd>${esc(v.toLocaleString())}</dd></div>`).join("")}</dl>
        ${reasons ? `<div><b>Skipped or failed</b><ul>${reasons}</ul></div>`:""}
        <div class="mail-paper"><b>${esc(d.subject)}</b><p>${esc(d.body)}</p></div>
        ${queued && !mail.enabled ? "<p>Preview only. Email delivery is disconnected.</p>":""}`,
        ready?"Continue to send":"",()=>sendCampaign(d,queued));
    } catch(err){toast(err.message,{title:"Could not load campaign",kind:"err"});}
    finally {if (seq===mail.seq && $("#mail-panel")) $("#camp-new").disabled=false;}
  }
  async function sendCampaign(c,queued){
    const id = c.campaign_id, n = Math.min(500,queued);
    if (!mail.enabled || mail.sending.has(id)) return;
    const ok = await confirmDialog({title:"Send campaign?",body:`Send “${c.name}” now to up to ${n} eligible recipients? ${queued>500?"Remaining emails stay queued for another batch. ":""}This cannot be undone.`,confirm:"Send now"});
    if (!ok || mail.sending.has(id)) return;
    mail.sending.add(id);
    try{
      const r = await post(`/api/outreach/campaigns/${encodeURIComponent(id)}/send`,{});
      if (r.simulated) toast("No emails sent. Connect a provider to send this campaign.",{title:"Preview only",kind:"info"});
      else toast(`${r.sent} sent, ${r.skipped} skipped, ${r.failed} failed.`,{title:"Campaign update",ms:7000});
    } catch(err){toast(err.message,{title:"Check campaign status before retrying",kind:"err"});}
    finally {
      mail.sending.delete(id);
      if (S.activePage==="outreach") loadOutreach("campaigns");
    }
  }

  // --- Analytics -----------------------------------------------------------
  // Validated categorical palette (dataviz skill reference order — passes the
  // adjacent-pair CVD gates in light mode). Fixed order, never cycled.
  const VIZ_CAT = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#4a3aa7", "#e34948"];
  // Blue ordinal ramp for ordered funnel stages (steps 250→700; light end ≥2:1).
  const VIZ_FUNNEL = ["#86b6ef", "#5598e7", "#3987e5", "#256abf", "#184f95", "#0d366b"];
  const POOL_STAGE_ORDER = ["sourced", "contacted", "screening", "submitted", "hired", "rejected"];

  // --- SVG chart primitives (self-contained, no library) -------------------
  function svgDonut(segs, opt = {}){
    const size = opt.size || 172, thick = opt.thick || 26;
    const clean = segs.filter(s => s.value > 0);
    const total = clean.reduce((a, s) => a + s.value, 0);
    const r = (size - thick) / 2, cx = size / 2, cy = size / 2, C = 2 * Math.PI * r;
    let angle = 0;
    const arcs = clean.map(s => {
      const frac = s.value / total, len = frac * C;
      const gap = clean.length > 1 ? Math.min(3.5, len * 0.4) : 0;
      const dash = Math.max(0.5, len - gap);
      const seg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${s.color}" stroke-width="${thick}"
        stroke-dasharray="${dash} ${C - dash}" transform="rotate(${angle - 90} ${cx} ${cy})"><title>${esc(s.label)}: ${s.value.toLocaleString()} (${Math.round(frac * 100)}%)</title></circle>`;
      angle += frac * 360;
      return seg;
    }).join("");
    const centerVal = opt.centerValue != null ? opt.centerValue : total;
    return `<svg viewBox="0 0 ${size} ${size}" class="viz-donut" role="img" aria-label="${esc(opt.centerLabel || "donut")}">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--line)" stroke-width="${thick}"/>
      ${arcs}
      <text x="${cx}" y="${cy - 1}" text-anchor="middle" class="viz-big">${Number(centerVal).toLocaleString()}</text>
      <text x="${cx}" y="${cy + 18}" text-anchor="middle" class="viz-cap">${esc(opt.centerLabel || "total")}</text>
    </svg>`;
  }
  const vizLegend = segs => `<div class="viz-legend">${segs.filter(s => s.value > 0).map(s =>
    `<span class="viz-leg"><i style="background:${s.color}"></i>${esc(s.label)}<b>${s.value.toLocaleString()}</b></span>`).join("")}</div>`;

  const compactNum = n => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M"
    : n >= 1000 ? (n / 1000).toFixed(n >= 1e5 ? 0 : 1) + "k" : String(n);
  function hbars(items, opt = {}){
    const fmt = opt.fmt || (v => v.toLocaleString());
    const max = Math.max(1, ...items.map(i => i.value));
    return `<div class="viz-bars">${items.map((it, idx) => {
      const color = it.color || (opt.ramp ? opt.ramp[Math.min(idx, opt.ramp.length - 1)] : "var(--accent)");
      const pct = 100 * it.value / max;
      return `<div class="viz-brow" title="${esc(it.label)}: ${it.value.toLocaleString()}">
        <span class="viz-blbl" title="${esc(it.label)}">${esc(it.label)}</span>
        <span class="viz-btrack"><i class="viz-bfill" style="width:${it.value ? pct : 0}%;background:${color}"></i></span>
        <span class="viz-bval">${fmt(it.value)}</span></div>`;
    }).join("")}</div>`;
  }

  function svgGauge(pct, opt = {}){
    const size = opt.size || 156, thick = 15, r = (size - thick) / 2, cx = size / 2, cy = size / 2, C = 2 * Math.PI * r;
    const frac = Math.max(0, Math.min(100, pct)) / 100;
    return `<svg viewBox="0 0 ${size} ${size}" class="viz-gauge" role="img" aria-label="${esc((opt.label || "") + " " + Math.round(pct) + "%")}">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--line)" stroke-width="${thick}"/>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${opt.color || "var(--accent)"}" stroke-width="${thick}" stroke-linecap="round"
        stroke-dasharray="${frac * C} ${C}" transform="rotate(-90 ${cx} ${cy})"/>
      <text x="${cx}" y="${cy - 1}" text-anchor="middle" class="viz-big">${Math.round(pct)}%</text>
      <text x="${cx}" y="${cy + 18}" text-anchor="middle" class="viz-cap">${esc(opt.label || "")}</text>
    </svg>`;
  }
  const vizCard = (title, body, sub = "") =>
    `<div class="viz-card"><div class="viz-head"><h3>${esc(title)}</h3>${sub ? `<span class="viz-sub">${esc(sub)}</span>` : ""}</div>${body}</div>`;

  function stat(value, label, sub, accent){
    return `<div class="an-stat"><b${accent ? ' class="accent"' : ""}>${esc(value)}</b>
      <span>${esc(label)}</span>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
  }
  // Ordered ATS pipeline for the hiring funnel (terminal states shown apart).
  const FUNNEL_ORDER = [["applied","Applied"],["screening","Screening"],
                        ["interview","Interview"],["offer","Offer"],["hired","Hired"]];

  const extensionAnalyticsFilters = {days:30, date_from:"", date_to:"", team_id:"", member_id:"", platform:"", provider:"", outcome:"", page:1, orgId:null};
  const websiteLookupFilters = {days:30, date_from:"", date_to:"", member_id:"", outcome:"", page:1, orgId:null};
  function renderWebsiteLookupReport(data){
    const f = websiteLookupFilters, s = data.summary || {};
    const option = (value, label, selected) => `<option value="${esc(value)}"${String(value) === String(selected) ? " selected" : ""}>${esc(label)}</option>`;
    const daily = data.daily || [], members = data.members || [], activity = data.activity || [];
    const pages = Math.max(1, Math.ceil((data.activity_total || 0) / (data.activity_page_size || 50)));
    return `<div class="an-section"><h2>Website contact lookups</h2>
      <p class="team-note">${esc(data.organization?.org_name || "Your organization")} · Organization lookups by UTC date. Event times are local.</p>
      <button class="report-link" data-reset-report>Clear filters</button><div class="extension-filters">
        <label>Period<select class="input" data-website-filter="days">${[7,30,90,365].map(n => option(n, `Last ${n} days`, f.days)).join("")}</select></label>
        <label>From (UTC)<input class="input" type="date" data-website-filter="date_from" value="${esc(f.date_from)}"></label>
        <label>To (UTC)<input class="input" type="date" data-website-filter="date_to" value="${esc(f.date_to)}"></label>
        <label>Team member<select class="input" data-website-filter="member_id">${option("", "All members", f.member_id)}${(data.member_options || []).map(m => option(m.user_id, m.name || m.email || "Team member", f.member_id)).join("")}</select></label>
        <label>Result<select class="input" data-website-filter="outcome">${option("", "All results", f.outcome)}${[["found","Found"],["not_found","Not found"],["failed","Failed"],["queued","Queued"],["processing","Processing"]].map(([v,l]) => option(v,l,f.outcome)).join("")}</select></label>
      </div>
      ${(f.date_from || f.date_to) ? `<p class="team-note">Select both dates for an exact range. Clear both to use the rolling period.</p>` : ""}
      <div class="an-grid">
        ${stat(s.lookups || 0, "Lookups")}${stat(s.found || 0, "Found", "contact located", true)}
        ${stat(s.not_found || 0, "Not found")}${stat(s.failed || 0, "Failed")}
        ${stat(s.waiting || 0, "Waiting or running")}${stat(s.credits_charged || 0, "Credits charged")}
      </div>
      <div class="team-head extension-detail-head"><h3>Daily activity</h3><span class="team-note">${daily.length} active ${daily.length===1?"day":"days"}</span></div>
      ${daily.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Date (UTC)</th><th>Lookups</th><th>Found</th><th>Not found</th><th>Failed</th></tr></thead><tbody>${daily.map(d => `<tr><td>${esc(d.date)}</td><td>${Number(d.lookups)}</td><td>${Number(d.found)}</td><td>${Number(d.not_found)}</td><td>${Number(d.failed)}</td></tr>`).join("")}</tbody></table></div>` : emptyState("No website lookups in this period", "Try a longer period or different filters.", "fa-calendar-days")}
      <div class="team-head extension-detail-head"><h3>Team member activity</h3></div>
      ${members.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Member</th><th>Lookups</th><th>Found</th><th>Not found</th><th>Failed</th></tr></thead><tbody>${members.map(m => `<tr><td>${esc(m.email || "Former member")}</td><td>${Number(m.lookups)}</td><td>${Number(m.found)}</td><td>${Number(m.not_found)}</td><td>${Number(m.failed)}</td></tr>`).join("")}</tbody></table></div>` : emptyState("No team activity", "Website searches will appear here.", "fa-users")}
      <div class="team-head extension-detail-head"><h3>Lookup history</h3><span class="team-note">${Number(data.activity_total || 0).toLocaleString()} requests</span></div>
      ${activity.length ? `<div class="table-wrap extension-event-table" tabindex="0" aria-label="Website lookup history"><table class="table"><thead><tr><th>Member</th><th>Candidate</th><th>Result</th><th>Source</th><th>Details</th><th>Credits</th><th>Requested</th></tr></thead><tbody>${activity.map(a => `<tr><td>${esc(a.member_email)}</td><td><div class="cell-name">${esc(a.candidate_name)}</div><div class="cell-sub">${esc(a.directory || "MedHunt profiles")} · ${esc(a.npi || a.profile_id || "—")}</div></td><td><span class="badge${a.outcome === "found" ? " accent" : ""}">${esc((a.outcome || "unknown").replaceAll("_", " "))}</span></td><td>${esc(a.source || "—")}</td><td>${esc(a.detail || "—")}</td><td>${Number(a.credits_charged || 0)}</td><td>${a.created_at ? esc(new Date(a.created_at).toLocaleString()) : "—"}</td></tr>`).join("")}</tbody></table></div>` : emptyState("No lookup history matches", "Try another date or team member.", "fa-list")}
      ${pages > 1 ? `<div class="extension-pages"><button class="btn small" data-website-page="${data.activity_page - 1}"${data.activity_page <= 1 ? " disabled" : ""}>Previous</button><span>Page ${data.activity_page} of ${pages}</span><button class="btn small" data-website-page="${data.activity_page + 1}"${data.activity_page >= pages ? " disabled" : ""}>Next</button></div>` : ""}
    </div>`;
  }
  function renderExtensionAnalytics(ext){
    const ex = ext.summary || {}, members = ext.members || [], days = ext.daily || [];
    const activity = ext.activity || [], sources = ext.sources || [];
    const current = extensionAnalyticsFilters;
    const option = (value, label, selectedValue) => `<option value="${esc(value)}"${value === selectedValue ? " selected" : ""}>${esc(label)}</option>`;
    const teamOptions = (ext.team_options || []).map(t => option(t.team_id, t.name, current.team_id)).join("");
    const memberOptions = (ext.member_options || []).map(m => option(m.user_id, m.name || m.email || "Team member", current.member_id)).join("");
    const platformOptions = (ext.platform_options || ext.source_options || []).map(s => option(s, s, current.platform)).join("");
    const providerOptions = (ext.provider_options || []).map(s => option(s, lookupProviderLabel(s), current.provider)).join("");
    const sourceBody = sources.length
      ? `<div class="table-wrap"><table class="table"><thead><tr><th>Platform</th><th>Total</th><th>Found</th><th>No contact</th><th>Failed</th><th>Found rate</th></tr></thead><tbody>${sources.map(s => `<tr><td>${esc(s.source)}</td><td>${Number(s.checks).toLocaleString()}</td><td>${Number(s.enriched).toLocaleString()}</td><td>${Number(s.not_found || 0).toLocaleString()}</td><td>${Number(s.failed || 0).toLocaleString()}</td><td>${s.checks ? Math.round(100 * s.enriched / s.checks) : 0}%</td></tr>`).join("")}</tbody></table></div>`
      : emptyState("No source activity", "Sources appear after an extension check.", "fa-puzzle-piece");
    const pageCount = Math.max(1, Math.ceil((ext.activity_total || 0) / (ext.activity_page_size || 50)));
    return `<div class="an-section"><h2>Extension activity</h2>
      <p class="team-note">${ext.team ? `Team usage: ${esc(ext.team.name)}` : ext.scope === "organization" ? "Organization-wide usage" : ext.scope === "team" ? "Your team usage" : "Your usage"}. Daily totals use UTC. Event times are local.</p>
      ${ext.error ? `<p class="team-note" role="alert">${esc(ext.error)}</p>` : ""}
      <button class="report-link" data-reset-report>Clear filters</button><div class="extension-filters">
        <label>Period<select class="input" data-extension-filter="days">${[7,30,90,365].map(n => option(n, `Last ${n} days`, current.days)).join("")}</select></label>
        <label>From (UTC)<input class="input" type="date" data-extension-filter="date_from" value="${esc(current.date_from)}"></label>
        <label>To (UTC)<input class="input" type="date" data-extension-filter="date_to" value="${esc(current.date_to)}"></label>
        ${["organization", "team"].includes(ext.scope) && teamOptions ? `<label>Team<select class="input" data-extension-filter="team_id">${option("", "All teams", current.team_id)}${teamOptions}</select></label>` : ""}
        ${ext.scope === "organization" ? `<label>Member<select class="input" data-extension-filter="member_id">${option("", "All members", current.member_id)}${memberOptions}</select></label>` : ""}
        <label>Platform<select class="input" data-extension-filter="platform">${option("", "All platforms", current.platform)}${platformOptions}</select></label>
        <label>Lookup provider<select class="input" data-extension-filter="provider">${option("", "All providers", current.provider)}${providerOptions}</select></label>
        <label>Outcome<select class="input" data-extension-filter="outcome">${option("", "All outcomes", current.outcome)}${option("success", "Found", current.outcome)}${option("not_found", "No contact", current.outcome)}${option("failed", "Failed", current.outcome)}</select></label>
      </div>
      ${(current.date_from || current.date_to) ? `<p class="team-note">Select both UTC dates for an exact range. Clear both to return to the rolling period.</p>` : ""}
      <div class="an-grid">
        ${stat(ex.users || 0, "People who used it")}
        ${stat(ex.checks || 0, "Total lookups")}
        ${stat(ex.enrichments || 0, "Found", "usable contact found", true)}
        ${stat(ex.not_found || 0, "No contact", "no usable contact found")}
        ${stat(ex.failed || 0, "Failed", "errors or unclear results")}
        ${stat(ex.candidates_enriched || 0, "Unique candidates found", "successful lookups", true)}
        ${stat(ex.sms_sent || 0, "SMS sent", "by date and member")}
        ${stat(ex.sms_replies || 0, "SMS replies", "by date and member")}
        ${stat(ex.sms_assignments || 0, "Reply assignments", "by date and member")}
      </div>
      <div class="team-head extension-detail-head"><h3>Daily activity</h3><span class="team-note">${days.length} active ${days.length===1?"day":"days"} · Total = Found + No contact + Failed</span></div>
      ${days.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Date (UTC)</th><th>People</th><th>Total</th><th>Found</th><th>No contact</th><th>Failed</th><th>Unique candidates</th></tr></thead><tbody>${days.map(d => `<tr><td>${esc(d.date)}</td><td>${Number(d.users).toLocaleString()}</td><td>${Number(d.checks).toLocaleString()}</td><td>${Number(d.enrichments).toLocaleString()}</td><td>${Number(d.not_found || 0).toLocaleString()}</td><td>${Number(d.failed || 0).toLocaleString()}</td><td>${Number(d.candidates_enriched).toLocaleString()}</td></tr>`).join("")}</tbody></table></div>`
        : emptyState("No extension activity in this period", "Try a longer period or different filters.", "fa-calendar-days")}
      ${providerDailyTable(ext.provider_daily)}
      <div class="viz-grid extension-detail-grid">
        ${vizCard("Platform activity", sourceBody, "lookup results by platform")}
        ${vizCard("User activity", members.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Member</th><th>Total</th><th>Found</th><th>No contact</th><th>Failed</th><th>Unique candidates</th><th>Last used</th></tr></thead><tbody>${members.map(m => `<tr><td><div class="cell-name">${esc(m.name || m.email || "Team member")}</div><div class="cell-sub">${esc(m.email || "")}</div></td><td>${Number(m.checks).toLocaleString()}</td><td>${Number(m.enriched).toLocaleString()}</td><td>${Number(m.not_found || 0).toLocaleString()}</td><td>${Number(m.failed || 0).toLocaleString()}</td><td>${Number(m.candidates_enriched).toLocaleString()}</td><td>${m.last_used_at ? esc(shortTime(m.last_used_at)) : "—"}</td></tr>`).join("")}</tbody></table></div>` : emptyState("No extension use yet", "User activity will appear here.", "fa-users"), "who used MedHunt and when")}
      </div>
      <div class="team-head extension-detail-head"><h3>Extension event log</h3><span class="team-note">${Number(ext.activity_total || 0).toLocaleString()} events</span></div>
      ${activity.length ? `<div class="table-wrap extension-event-table" tabindex="0" aria-label="Extension event log"><table class="table"><thead><tr><th>Member</th><th>Candidate</th><th>Platform</th><th>Provider</th><th>Outcome</th><th>API response</th><th>Run ID</th><th>Event ID</th><th>Date &amp; time</th></tr></thead><tbody>${activity.map(a => `<tr><td><div class="cell-name">${esc(a.user_name || "Team member")}</div><div class="cell-sub">${esc(a.user_email || "")}</div></td><td>${a.candidate_name ? `<div class="cell-name">${esc(a.candidate_name)}</div>` : ""}<div class="cell-sub">${esc(a.candidate_id || "—")}</div></td><td>${esc(a.platform || a.source || "Unknown")}</td><td>${esc(lookupProviderLabel(a.provider))}</td><td><span class="badge${a.enriched ? " accent" : ""}">${esc(lookupOutcomeLabel(a.outcome || a.status))}</span></td><td>${["quick_sourcer","experimental_hub","apify_fallback","apify_truepeoplesearch"].includes(a.provider) ? `<button class="btn small" data-extension-response="${esc(a.event_id)}">View response</button>` : "—"}</td><td><span class="event-ref" title="${esc(a.run_id || "—")}">${esc(a.run_id || "—")}</span></td><td><span class="event-ref" title="${esc(a.event_id || "—")}">${esc(a.event_id || "—")}</span></td><td>${a.used_at ? esc(new Date(a.used_at).toLocaleString()) : "—"}</td></tr>`).join("")}</tbody></table></div>`
        : emptyState("No events match these filters", "Try a different period or filter.", "fa-list")}
      ${pageCount > 1 ? `<div class="extension-pages"><button class="btn small" data-extension-page="${ext.activity_page - 1}"${ext.activity_page <= 1 ? " disabled" : ""}>Previous</button><span>Page ${ext.activity_page} of ${pageCount}</span><button class="btn small" data-extension-page="${ext.activity_page + 1}"${ext.activity_page >= pageCount ? " disabled" : ""}>Next</button></div>` : ""}
    </div>`;
  }
  let _analyticsReq = 0;

  function quickSourcerResponseSummary(data){
    const raw = data.api_response || {};
    const httpStatus = Number(raw.http_status || 0);
    const exception = String(raw.exception || "");
    const detail = String(raw.body && raw.body.detail || "");
    if (/QueuePool limit/i.test(detail)) return {
      title:"Quick Sourcer ran out of database connections",
      explanation:"Quick Sourcer returned a server error while waiting for a free database connection.",
      action:"Try again later. If this repeats, an administrator should check Quick Sourcer's database capacity and how many lookups Medhunt1 sends at once.",
    };
    if (/Timeout/i.test(exception)) return {
      title:"Quick Sourcer did not answer in time",
      explanation:"Medhunt1 waited for Quick Sourcer, but no reply arrived before the time limit.",
      action:"Try the lookup again. If this happens often, check Quick Sourcer's response times and Medhunt1's connection logs.",
    };
    if (httpStatus === 429) return {
      title:"Quick Sourcer is limiting requests",
      explanation:"Quick Sourcer asked Medhunt1 to slow down.",
      action:"Try again later. An administrator can review the lookup rate.",
    };
    if (httpStatus >= 500) return {
      title:"Quick Sourcer returned a server error",
      explanation:`Quick Sourcer replied with HTTP ${httpStatus}, so this lookup could not finish.`,
      action:"Try again later. If this repeats, an administrator should check Quick Sourcer's server logs.",
    };
    if (httpStatus >= 400) return {
      title:"Quick Sourcer rejected the request",
      explanation:`Quick Sourcer replied with HTTP ${httpStatus}.`,
      action:"An administrator should check the request and Quick Sourcer connection settings.",
    };
    if (data.lookup_status === "found") return {
      title:"Quick Sourcer found a record",
      explanation:"The search completed successfully.", action:"",
    };
    if (data.lookup_status === "not_found") return {
      title:"Quick Sourcer found no record",
      explanation:"The search completed, but no matching record was returned.", action:"",
    };
    return {
      title:"The lookup did not finish",
      explanation:"The saved details below show the error returned for this lookup.",
      action:"Try again later. If this repeats, ask an administrator to check the service logs.",
    };
  }
  function lookupProviderLabel(key) {
    return ({quick_sourcer:"Quick Sourcer", experimental_hub:"Experimental",
      apify_truepeoplesearch:"Apify", apify_fallback:"Apify fallback"})[key] || key || "Unknown";
  }

  function lookupOutcomeLabel(key) {
    return ({found:"Found", success:"Found", not_found:"No contact",
      failed:"Failed"})[key] || key || "Unknown";
  }

  function providerDailyTable(rows) {
    if (!rows?.length) return "";
    const num = n => Number(n || 0).toLocaleString();
    return `<div class="team-head extension-detail-head"><h3>Daily API activity</h3>
      <span class="team-note">Each lookup counts once under its final provider.</span></div>
      <div class="table-wrap" tabindex="0" aria-label="Daily API activity"><table class="table">
        <thead><tr><th>Date (UTC)</th><th>Provider</th><th>People</th><th>Total</th><th>Found</th>
        <th>No contact</th><th>Failed</th><th>Unique candidates</th></tr></thead>
        <tbody>${rows.map(d => `<tr><td>${esc(d.date)}</td><td>${esc(lookupProviderLabel(d.provider))}</td>
          <td>${num(d.users)}</td><td>${num(d.checks)}</td><td>${num(d.success)}</td>
          <td>${num(d.not_found)}</td><td>${num(d.failed)}</td>
          <td>${num(d.candidates_enriched)}</td></tr>`).join("")}</tbody></table></div>`;
  }

  function lookupProviderDetails(data) {
    const card = (label, status, record) => `<section class="lookup-response-summary">
      <span class="lookup-response-eyebrow">${esc(label)}</span>
      <h3>${esc(lookupOutcomeLabel(status))}</h3>
      ${record && Object.keys(record).length ? `<details class="lookup-response-raw" open>
        <summary>Saved response</summary><pre>${esc(JSON.stringify(record, null, 2))}</pre></details>` : "<p>No response data available.</p>"}
    </section>`;
    const hub = data.experimental, apify = data.apify;
    return `<div class="lookup-response">${hub ? card("Experimental",hub.status,hub.response) : ""}
      ${card("Apify",apify.status,apify.record)}</div>`;
  }
  async function openExtensionApiResponse(eventId){
    adminModal("Lookup details", loading("Loading response..."));
    const orgId = S.employer && S.employer.employer_id || "";
    const params = orgId ? `?employer_id=${encodeURIComponent(orgId)}` : "";
    try {
      const data = await get(`/api/analytics/medhunt/events/${encodeURIComponent(eventId)}/response${params}`);
      if (!data.available){
        const failed = data.lookup_status === "failed";
        adminModal("Lookup details", emptyState(
          failed ? "This lookup failed" : "No API response saved for this event",
          data.message || "The lookup event was recorded, but its API response is unavailable."
        ));
        return;
      }
      if (data.apify) {
        adminModal("Lookup details", lookupProviderDetails(data));
        return;
      }
      const summary = quickSourcerResponseSummary(data);
      const raw = data.api_response || {};
      const body = data.api_response == null ? "No HTTP response body" :
        typeof data.api_response === "string" ? data.api_response : JSON.stringify(data.api_response, null, 2);
      const technicalStatus = raw.http_status ? `HTTP ${esc(raw.http_status)}` : raw.exception ? esc(raw.exception) : "Saved response";
      adminModal("Lookup details", `<div class="lookup-response">
        <div class="lookup-response-summary" role="status">
          <span class="lookup-response-eyebrow">${esc(data.lookup_status || "Lookup")} · ${technicalStatus}</span>
          <h3>${esc(summary.title)}</h3>
          <p>${esc(summary.explanation)}</p>
          ${summary.action ? `<p class="lookup-response-action">${esc(summary.action)}</p>` : ""}
        </div>
        <details class="lookup-response-raw"${data.lookup_status === "failed" ? " open" : ""}>
          <summary>Raw response and technical details</summary>
          ${data.error ? `<p>Stored error: ${esc(data.error)}</p>` : ""}
          <pre>${esc(body)}</pre>
        </details>
      </div>`);
    } catch(e){
      adminModal("Lookup details", errorState("Could not load API response", e.message || ""));
    }
  }
  function reportOverview(d){
    const {pools, messaging, contacts, sourcing_runs:runs, medhunt:m={}} = d;
    const stages = ATS_STAGES.map(stage => ({
      label:dashStages[stage][0], color:dashStages[stage][1], value:pools.by_stage?.[stage] || 0
    }));
    const pipeline = pools.shortlisted ? `<div class="viz-donut-wrap">
      ${svgDonut(stages,{centerLabel:"pool entries"})}${vizLegend(stages)}</div>
      <p class="report-foot">${pools.worked.toLocaleString()} entries (${pools.worked_pct}%) are past the Sourced stage.</p>` :
      emptyState("No pool entries yet","Add candidates to a talent pool to see stage counts.","fa-layer-group");
    const messages = messaging.sent || messaging.received || messaging.threads ? `
      <div class="report-highlight"><strong>${messaging.threads.toLocaleString()}</strong> conversations</div>
      ${hbars([{label:"Sent",value:messaging.sent,color:"#2466ec"},{label:"Received",value:messaging.received,color:"#12a69b"}])}
      <button class="report-link" data-report="conversations">View conversations <i class="fas fa-arrow-right"></i></button>` :
      emptyState("No messages yet","Sent and received messages will appear here.","fa-comments");
    return `<div class="report-period"><h2>My activity</h2>
      <select aria-label="Activity period" id="report-period">${[7,30,90,365].map(n=>`<option value="${n}" ${n===d.window_days?"selected":""}>Last ${n} days</option>`).join("")}</select></div>
      ${workMetrics([["Contacts revealed",contacts.released_recent,"address-card",contacts.released_total.toLocaleString()+" all time"],
        ["Extension checks",m.attempts_recent,"puzzle-piece"],["Enrichments",m.enriched_recent,"user-check",(m.enriched_total||0).toLocaleString()+" all time"],
        ["SMS sent",m.sms_sent_recent,"comment-dots",`${m.sms_replies_recent || 0} replies · ${m.sms_assignments_recent || 0} assignments`]])}
      <div class="viz-grid">
        ${vizCard("My talent pipeline",pipeline,pools.pools+" owned "+(pools.pools===1?"pool":"pools")+" · Current")}
        ${vizCard("In-app messages",messages,"All time")}
      </div>
      <div class="report-period"><h2>Sourcing totals</h2><span>All time</span></div>
      ${workMetrics([["Sourcing runs",runs.runs,"magnifying-glass"],["Candidates ranked",runs.candidates_ranked,"users"],
        ["Avg. run score",runs.runs ? runs.avg_match_score : null,"chart-simple"],["Saved searches",d.saved_searches,"bookmark"]])}`;
  }
  function reportMarket(mk){
    const P = mk.providers, jobs = mk.jobs_active;
    const specs = mk.demand_specialty.map((s,i)=>({label:s.label,value:s.count,color:VIZ_CAT[i%7]}));
    const other = jobs - specs.reduce((n,s)=>n+s.value,0);
    if (other > 0) specs.push({label:"Other or unspecified",value:other,color:"#b9c8e1"});
    const bars = (items,color) => items.length ? hbars(items.map(s=>({label:s.label,value:s.count,color}))) :
      emptyState("No results","No figures are available for this breakdown.","fa-chart-column");
    const reach = P.listable ? `<div class="viz-gauge-wrap">${svgGauge(P.reachable_pct,{label:"with contact",color:"#0a9f92"})}
      <div class="viz-side"><div class="viz-fig"><b>${P.listable.toLocaleString()}</b><span>Listable profiles</span></div>
      <div class="viz-fig"><b>${P.reachable.toLocaleString()}</b><span>Email or phone on file</span></div></div></div>` :
      emptyState("No provider profiles","Directory coverage will appear here.","fa-user-doctor");
    return `<div class="report-period"><h2>Talent market</h2><span>Snapshot from ${esc(new Date(mk.market_refreshed_at).toLocaleString())}</span></div>
      ${workMetrics([["Listable profiles",P.listable,"user-doctor"],["Open jobs",jobs,"briefcase"],["States + DC covered",P.states,"map-location-dot"],
        ["My credit balance",mk.credits.balance,"coins",mk.credits.spent.toLocaleString()+" spent all time"]])}
      <div class="viz-grid">
        ${vizCard("Directory coverage",reach)}
        ${vizCard("Open jobs by specialty",jobs ? `<div class="viz-donut-wrap">${svgDonut(specs,{centerLabel:"open jobs"})}${vizLegend(specs)}</div>` :
          emptyState("No open jobs","","fa-briefcase"))}
        ${vizCard("Top professions",bars(mk.supply,"#2368eb"))}
        ${vizCard("Top states for open jobs",bars(mk.demand_state,"#0b9d92"))}
      </div>`;
  }
  function reportConversations(data){
    const threads = data.conversations || [];
    const sent = threads.reduce((n,c)=>n+c.messages_sent,0);
    const received = threads.reduce((n,c)=>n+c.messages_received,0);
    const mutual = threads.filter(c=>c.messages_sent && c.messages_received).length;
    return `${workMetrics([["Conversations",threads.length,"comments"],["Messages sent",sent,"paper-plane"],
      ["Messages received",received,"inbox"],["Two-way conversations",mutual,"right-left"]])}
      <div class="work-card work-pad"><div class="report-period"><h2>Conversation history</h2>
        <label class="tp-search"><i class="fas fa-magnifying-glass"></i><input id="report-search" type="search" aria-label="Search conversations" placeholder="Search contacts or stages"></label></div>
        ${threads.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Contact</th><th>Stage</th><th>Sent</th><th>Received</th><th>Last activity</th></tr></thead>
          <tbody>${threads.map(c=>`<tr><td><button class="report-link" data-conversation="${esc(c.thread_id)}">${esc(c.candidate || "Open conversation")}</button></td>
            <td>${c.ats_stage ? `<span class="badge">${esc(c.ats_stage)}</span>` : "—"}</td><td>${c.messages_sent}</td><td>${c.messages_received}</td>
            <td>${c.last_message_at ? esc(shortTime(c.last_message_at)) : "—"}</td></tr>`).join("")}</tbody></table></div>
          <p id="report-none" hidden>No conversations match this search.</p>` :
          emptyState("No conversations yet","Your threads will appear here.","fa-comments")}</div>`;
  }
  const reports = {overview:"#report-overview",market:"#report-market",website:"#website-lookups-report",
    extension:"#analytics-extension",conversations:"#report-conversations"};
  let reportTab = "overview", overviewDays = 30, reportOrg = "", reportSearch = "";
  function enterAnalytics(){
    const seq = ++_analyticsReq;
    const panel = $("#analytics-panel");
    reportTab = "overview";
    reportSearch = "";
    $("#report-nav [data-report=website]").hidden = true;
    Object.values(reports).forEach(id=>$(id).replaceChildren());
    panel.onclick = event => {
      const el = event.target.closest("button");
      if (!el || el.disabled) return;
      if (el.dataset.report) return loadAnalytics(el.dataset.report);
      if (el.dataset.conversation) return showPage("messages",{threadId:el.dataset.conversation});
      if (el.dataset.extensionResponse) return openExtensionApiResponse(el.dataset.extensionResponse);
      if (el.hasAttribute("data-work-retry")) return loadAnalytics();
      if (el.dataset.extensionPage || el.dataset.websitePage){
        const f = reportTab === "extension" ? extensionAnalyticsFilters : websiteLookupFilters;
        f.page = Number(el.dataset.extensionPage || el.dataset.websitePage);
        loadAnalytics();
      }
      if (el.hasAttribute("data-reset-report")){
        const f = reportTab === "extension" ? extensionAnalyticsFilters : websiteLookupFilters;
        for (const k of Object.keys(f)) if (k !== "orgId") f[k] = k === "page" ? 1 : k === "days" ? 30 : "";
        loadAnalytics();
      }
    };
    panel.onchange = event => {
      const input = event.target;
      if (input.id === "report-period") {overviewDays = Number(input.value); return loadAnalytics();}
      const key = input.dataset.extensionFilter || input.dataset.websiteFilter;
      if (!key) return;
      const f = input.dataset.extensionFilter ? extensionAnalyticsFilters : websiteLookupFilters;
      f[key] = key === "days" ? Number(input.value) : input.value;
      if (key === "days") f.date_from = f.date_to = "";
      if (key === "team_id") f.member_id = "";
      f.page = 1;
      loadAnalytics();
    };
    $("#report-nav").onclick = e => {
      const btn = e.target.closest("[data-report]");
      if (btn) loadAnalytics(btn.dataset.report);
    };
    $("#report-refresh").onclick = () => loadAnalytics();
    reportOrg = "";
    const orgReady = (async () => {
      const org = S.employer || (await get("/api/employers/me/dashboard?summary_only=true")).employer;
      if (seq !== _analyticsReq) return;
      reportOrg = org?.employer_id || "";
      for (const f of [extensionAnalyticsFilters, websiteLookupFilters]){
        if (f.orgId !== reportOrg){
          Object.keys(f).forEach(k=>{f[k] = k === "page" ? 1 : k === "days" ? 30 : "";});
          f.orgId = reportOrg;
        }
      }
      if (!reportOrg) return;
      const info = await get(`/api/employers/${reportOrg}/members`);
      if (seq === _analyticsReq) $("#report-nav [data-report=website]").hidden = !["owner","admin"].includes(info.my_role);
    })().catch(()=>{ if (seq === _analyticsReq) $("#report-nav [data-report=website]").hidden = true; });
    panel.orgReady = orgReady;
    loadAnalytics();
  }
  let reportRequest = 0;
  async function loadAnalytics(tab=reportTab,quiet=false){
    const seq = ++reportRequest, box = $("#analytics-panel"), target = $(reports[tab]);
    const active = () => S.activePage === "analytics" && seq === reportRequest;
    reportTab = tab;
    $$("#report-nav button").forEach(b => b.setAttribute("aria-pressed",String(b.dataset.report === tab)));
    Object.entries(reports).forEach(([key,selector])=>$(selector).hidden = key !== tab);
    box.setAttribute("aria-busy","true");
    $("#report-refresh").disabled = true;
    if (!target.childElementCount) target.innerHTML = loading("Loading report…");
    try {
      let html;
      if (tab === "overview") html = reportOverview(await get(`/api/analytics/sourcing?days=${overviewDays}&include_directory=false`));
      else if (tab === "market") html = reportMarket(await get("/api/analytics/market"));
      else if (tab === "conversations") html = reportConversations(await get("/api/analytics/conversations"));
      else {
        await box.orgReady;
        if (!active()) return;
        const ext = tab === "extension", f = ext ? extensionAnalyticsFilters : websiteLookupFilters;
        const params = new URLSearchParams();
        if (reportOrg) params.set("employer_id",reportOrg);
        Object.entries(f).forEach(([k,v])=>{if (k !== "orgId" && v) params.set(k,v);});
        const data = await get(`/api/analytics/${ext ? "medhunt" : "website-contact-lookups"}?${params}`);
        html = ext ? renderExtensionAnalytics(data) : renderWebsiteLookupReport(data);
      }
      if (!active() || (quiet && box.contains(document.activeElement))) return;
      target.innerHTML = html;
      labelWorkTables(target);
      const search = $("#report-search");
      if (search && tab === "conversations"){
        search.value = reportSearch;
        search.oninput = () => {
          reportSearch = search.value;
          let found = 0;
          target.querySelectorAll("tbody tr").forEach(row=>{
            row.hidden = ![row.cells[0],row.cells[1]].some(c=>c.textContent.toLowerCase().includes(reportSearch.trim().toLowerCase()));
            if (!row.hidden) found++;
          });
          if ($("#report-none")) $("#report-none").hidden = found > 0;
        };
        search.oninput();
      }
      $("#analytics-sub").textContent = "Updated " + new Date().toLocaleTimeString([], {hour:"numeric",minute:"2-digit"}) + " · Refreshes every 30 seconds";
    } catch(err) {
      if (!active() || (quiet && box.contains(document.activeElement))) return;
      $("#analytics-sub").textContent = "Report unavailable";
      target.innerHTML = workError(err.status === 422 ? err.message : "Couldn’t load this report.") +
        (["extension","website"].includes(tab) ? '<button class="tp-btn" data-reset-report>Clear filters</button>' : "");
    } finally {
      if (seq === reportRequest) {
        box.removeAttribute("aria-busy");
        $("#report-refresh").disabled = false;
      }
    }
  }

  // --- Saved searches ------------------------------------------------------
  // The saved params are exactly the directory filter state, so applying one is
  // just restoring S.provider and re-querying.
  function currentSearchParams(){
    const s = S.provider, out = {};
    Object.entries(s).forEach(([k, v]) => { if (v !== "" && v != null) out[k] = v; });
    if (!(out.radius_mi && (out.zip || out.city))) { delete out.radius_mi; delete out.zip; }
    return out;
  }
  function describeSearch(p){
    const bits = [p.q, p.license_title, p.specialty, p.state_code, p.city,
                  p.zip ? `Within ${p.radius_mi || 25} mi of ${p.zip}` : "",
                  p.resume_status === "with_resume" ? "with résumé" :
                  p.resume_status === "without_resume" ? "without résumé" : ""];
    return bits.filter(Boolean).join(" · ") || "all providers";
  }
  function renderSavedChips(){
    if (S.searches) renderDashboardSearches();
    const box = $("#saved-chips"); if (!box) return;
    const searches = (S.searches || []).filter(s => s.kind === "providers");
    box.innerHTML = searches.map(s => `
      <div>
        <button type="button" data-search="${esc(s.search_id)}"><strong>${esc(s.name)}</strong>
          <small>${esc(describeSearch(s.params || {}))}</small></button>
        <button type="button" data-search-del="${esc(s.search_id)}" aria-label="Delete ${esc(s.name)}"><i class="far fa-trash-can"></i></button>
      </div>`).join("") || "<p>Use Save search to keep your filters here.</p>";
    box.querySelectorAll("[data-search]").forEach(b => b.onclick = () => {
      $("#pd-saved").open = false;
      applySavedSearch(b.dataset.search);
    });
    box.querySelectorAll("[data-search-del]").forEach(b => b.onclick = async () => {
      $("#pd-saved").open = false;
      if (!await confirmDialog({title:"Delete saved search?", body:"This also stops its alerts.", confirm:"Delete", danger:true})) return;
      try { await del(`/api/saved-searches/${encodeURIComponent(b.dataset.searchDel)}`); loadSavedSearches(); }
      catch(err) { toast(err.message || "That did not work.", {title:"Something went wrong", kind:"err"}); }
    });
  }

  async function loadSavedSearches(){
    if (!isRecruiter()) return;
    try {
      const d = await get("/api/saved-searches");
      S.searches = d.items || [];
      renderSavedChips();
    } catch(e) {
      if (!S.searches) $("#saved-chips").innerHTML = "<p>Couldn’t load searches. Reopen to retry.</p>";
      if (S.activePage === "dashboard" && !S.searches && isRecruiter()){
        $("#dash-saved").innerHTML = dashEmpty("circle-exclamation", "Couldn’t load saved searches", "Please try again.", "Retry", "dashboard");
      }
    }
  }
  function applySavedSearch(id){
    const s = (S.searches || []).find(x => x.search_id === id);
    if (!s) return;
    Object.keys(S.provider).forEach(k => { S.provider[k] = ""; });
    S.provider.radius_mi = "25";
    Object.entries(s.params || {}).forEach(([k, v]) => {
      if (k in S.provider) S.provider[k] = typeof v === "boolean" ? (v ? "true" : "") : String(v);
    });
    S.providerOffset = 0;
    syncProviderControls();
    if (S.activePage === "dashboard") { showPage("providers"); window.scrollTo(0, 0); }
    else loadProviders();
    S.activeCounts = S.facetCategories;
    paintCounts();
    s.new_matches = 0;              // acknowledged by opening it
    renderSavedChips();
  }
  async function saveCurrentSearch(){
    const v = await formDialog({
      title: "Save this search",
      intro: "We'll alert you when new candidates match these filters.",
      submit: "Save search",
      fields: [{name:"name", label:"Name", required:true, wide:true,
                placeholder:"ICU RNs in Texas"}],
    });
    if (!v) return;
    const name = v.name;
    try {
      await post("/api/saved-searches", {name: name.trim(), params: currentSearchParams(), notify: true});
      toast("Search saved.");
      loadSavedSearches();
    } catch(e) { toast(e.status === 409 ? "You already have a search with that name. Pick another."
                                        : (e.message || "The search was not saved."),
                       {title:"Could not save search", kind:"err"}); }
  }
  // Re-count every saved search; growth since the last check becomes a
  // notification. This is what makes the Notifications page live — and it runs
  // for professionals (job alerts) as well as recruiters (candidate alerts),
  // on app load, since there is no scheduler yet.
  async function checkSavedSearches(){
    // Refreshes and repeat visits should not re-run every saved-search count.
    // A five-minute client throttle keeps notifications timely while avoiding
    // repeated database scans during ordinary navigation.
    const key = `hb_search_check_at:${S.user && S.user.user_id || "user"}`;
    try {
      const last = Number(localStorage.getItem(key) || 0);
      if (last && Date.now() - last < 5 * 60 * 1000) return;
    } catch(e) {}
    try {
      const d = await post("/api/saved-searches/check", {});
      try { localStorage.setItem(key, String(Date.now())); } catch(e) {}
      const byId = {};
      (d.results || []).forEach(r => { byId[r.search_id] = r.new; });
      (S.searches || []).forEach(s => { s.new_matches = byId[s.search_id] || 0; });
      renderSavedChips();
      if (d.notifications_created) refreshNotificationBadge();
    } catch(e) { /* non-critical */ }
  }
  async function refreshNotificationBadge(){
    try {
      const list = await get("/api/notifications");
      const n = (list || []).filter(x => !x.is_read).length;
      const el = $("#nav-notif");
      if (el){ el.textContent = n > 99 ? "99+" : String(n || ""); el.classList.toggle("hidden", !n); }
    } catch(e) {}
  }

  // --- Bulk selection ------------------------------------------------------
  function renderBulkBar(){
    const bar = $("#bulk-bar"); if (!bar) return;
    const n = S.selected.size;
    bar.classList.toggle("hidden", n === 0);
    const label = $("#bulk-count");
    if (label) label.textContent = `${n} selected`;
    const find = $("#bulk-find-contact");
    if (find) {
      const eligible = eligibleLookupIds();
      find.classList.toggle("hidden", !S.features.contact_lookup || !eligible.length);
      find.innerHTML = `<i class="fas fa-magnifying-glass"></i>Find contacts${eligible.length ? ` (${eligible.length})` : ""}`;
    }
    // "select all" reflects only the rows currently on screen.
    const boxes = $$("#providers-grid .row-check");
    const all = $("#bulk-all");
    if (all) all.checked = boxes.length > 0 && boxes.every(b => b.checked);
  }
  function togglePick(id, on){
    if (on) S.selected.add(id); else S.selected.delete(id);
    $$(`[data-pick="${CSS.escape(id)}"]`).forEach(box => {
      box.checked = on;
      box.closest("tr")?.classList.toggle("is-selected", on);
    });
    renderBulkBar();
    renderProviderBulkActions();
  }
  const DATA_COLS = 7;
  const dataInputs = {q:"#data-q", category:"#data-category", specialty:"#data-specialty",
    state_code:"#data-state", zip_code:"#data-zip", resume:"#data-resume", contact:"#data-contact"};
  function syncDataControls(){
    for (const [key, selector] of Object.entries(dataInputs)){
      const value = S.dataFilters[key] || "";
      const field = $(selector);
      if (field.tagName === "SELECT" && value && ![...field.options].some(o => o.value === value)) {
        field.add(new Option(value, value));
      }
      field.value = value;
    }
    $("#data-radius").value = S.dataFilters.radius_mi || "25";
    paintDataRadius();
  }
  function paintDataRadius(){
    const zip = $("#data-zip"), radius = $("#data-radius");
    radius.disabled = !/^\d{5}$/.test(zip.value);
    $("#dd-distance").hidden = radius.disabled;
    $("#dd-zip-label").textContent = zip.value;
    $("#data-radius-value").textContent = radius.value;
    $("#dd-zip-error").hidden = true;
    zip.removeAttribute("aria-invalid");
  }
  function paintDataFilters(){
    const f = S.dataFilters;
    const entries = {q:f.q, category:f.category, specialty:f.specialty, state_code:f.state_code,
      zip_code:f.zip_code && (f.radius_mi ? `Within ${f.radius_mi} mi of ${f.zip_code}` : f.zip_code),
      resume:f.resume && (f.resume === "with" ? "Has résumé" : "No résumé"),
      contact:f.contact && (f.contact === "with" ? "Contact on file" : "No contact on file")};
    const active = Object.entries(entries).filter(([,v]) => v);
    $("#dd-active").hidden = !active.length;
    $("#dd-chips").innerHTML = active.map(([key,value]) =>
      `<button type="button" data-clear-field="${key}" aria-label="Remove ${esc(value)}">${esc(value)} <i class="fas fa-xmark"></i></button>`).join("");
    $$("#dd-source button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.sourceType === (f.source || ""))));
  }
  function wireDataSearch(){
    const q = $("#data-q"), zip = $("#data-zip"), radius = $("#data-radius");
    const toggle = $("#dd-toggle"), help = $("#dd-help");
    let timer;
    function submit({force = false, source = S.dataFilters.source || ""} = {}){
      clearTimeout(timer);
      if (zip.value && zip.value.length !== 5){
        toggle.setAttribute("aria-expanded", "true");
        $("#dd-zip-error").hidden = false;
        zip.setAttribute("aria-invalid", "true");
        if (force) zip.focus();
        return;
      }
      const next = {source};
      for (const [key, selector] of Object.entries(dataInputs)) next[key] = $(selector).value.trim();
      next.radius_mi = next.zip_code ? radius.value : "";
      next.specialty_exact = next.specialty && (next.specialty !== S.dataFilters.specialty ||
        S.dataFilters.specialty_exact) ? "1" : "";
      if (force || Object.keys(next).some(k => next[k] !== (S.dataFilters[k] || ""))){
        S.dataFilters = next;
        dataFiltersChanged();
      }
    }
    function categoryChanged(){
      $("#data-specialty").value = "";
      loadDataSpecialties();
    }
    q.oninput = () => { clearTimeout(timer); timer = setTimeout(submit, 250); };
    zip.oninput = () => {
      clearTimeout(timer);
      zip.value = zip.value.replace(/\D/g, "").slice(0,5);
      paintDataRadius();
      if (!zip.value || zip.value.length === 5) timer = setTimeout(submit, 350);
    };
    radius.oninput = paintDataRadius;
    radius.onchange = () => submit();
    $("#dd-form").onsubmit = e => { e.preventDefault(); submit({force:true}); };
    $("#dd-filters").onchange = e => {
      if (e.target.tagName !== "SELECT") return;
      if (e.target.id === "data-category") categoryChanged();
      submit();
    };
    $("#dd-source").onclick = e => {
      const button = e.target.closest("button[data-source-type]");
      if (button) submit({source:button.dataset.sourceType});
    };
    $("#dd-chips").onclick = e => {
      const key = e.target.closest("[data-clear-field]")?.dataset.clearField;
      if (!key) return;
      $(dataInputs[key]).value = "";
      if (key === "category") categoryChanged();
      if (key === "zip_code") { radius.value = "25"; paintDataRadius(); }
      submit();
    };
    $("#data-reset").onclick = () => {
      clearTimeout(timer);
      const reload = !!$("#data-category").value;
      S.dataFilters = {};
      syncDataControls();
      if (reload) loadDataSpecialties();
      dataFiltersChanged();
      q.focus();
    };
    toggle.onclick = () => toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
    $("#dd-facet-retry").onclick = loadDataFacets;
    $("#dd-home").onclick = () => showPage("dashboard");
    document.addEventListener("click", e => { if (!help.contains(e.target)) help.open = false; });
    help.onkeydown = e => { if (e.key === "Escape"){ help.open = false; help.querySelector("summary").focus(); } };
  }
  async function loadDataFacets(){
    if (!isRecruiter() || S.dataFacetsLoading) return;
    $("#dd-facet-error").hidden = true;
    if (S.dataFacetsLoaded) return loadDataSpecialties();
    S.dataFacetsLoading = true;
    try {
      const f = await get("/api/data-directory/facets");
      for (const [id, values] of [["#data-category",f.categories],["#data-state",f.states]]){
        const field = $(id), selected = field.value;
        field.length = 1;
        for (const value of values || []) field.add(new Option(value,value));
        if (selected && !(values || []).includes(selected)) field.add(new Option(selected,selected));
        field.value = selected;
      }
      S.dataFacetsLoaded = true;
      loadDataSpecialties();
    } catch { $("#dd-facet-error").hidden = false; }
    finally { S.dataFacetsLoading = false; }
  }
  async function loadDataSpecialties(){
    const category = $("#data-category").value;
    const request = S.specialtyRequest = (S.specialtyRequest || 0) + 1;
    const select = $("#data-specialty");
    const selected = select.value;
    select.disabled = true;
    select.replaceChildren(new Option(selected || "Loading specialties…",selected));
    try {
      const result = await get("/api/data-directory/specialties?category=" + encodeURIComponent(category));
      if (request !== S.specialtyRequest) return;
      const value = select.value;
      const values = [...new Set(result.specialties || [])];
      if (value && !values.includes(value)) values.push(value);
      values.sort((a,b) => a.localeCompare(b));
      select.replaceChildren(new Option("Any specialty",""), ...values.map(v => new Option(v,v)));
      select.value = value;
      $("#dd-facet-error").hidden = true;
    } catch {
      if (request !== S.specialtyRequest) return;
      const value = select.value;
      select.replaceChildren(new Option("Any specialty",""));
      if (value) select.add(new Option(value,value,true,true));
      $("#dd-facet-error").hidden = false;
    } finally { if (request === S.specialtyRequest) select.disabled = false; }
  }

  function dataRow(p){ return renderDataRow(p, false); }
  function renderDataRow(p, inSearch){
    const unlocked = S.dataUnlocked.get(p.provider_id);
    const lookup = S.dataLookupJobs.get(p.source_record_key);
    const nameLocked = !unlocked?.name && !(lookup?.status === "completed" && lookup.name);
    const name = clean(unlocked?.name || (lookup?.status === "completed" ? lookup.name : null) || p.display_name) || "Name unavailable";
    const loc = [p.city, p.state_code, p.zip_code].filter(Boolean).join(", ");
    let contact;
    if (unlocked) {
      const lines = [unlocked.email ? `<a href="mailto:${esc(unlocked.email)}">${esc(unlocked.email)}</a>` : "",
                     unlocked.phone ? `<a href="tel:${esc(unlocked.phone)}">${esc(unlocked.phone)}</a>` : ""].filter(Boolean);
      contact = lines.length ? lines.join("<br>") : '<span class="cell-none">No contact on file</span>';
    } else if ((inSearch || lookup?.status !== "completed" || !(lookup.email || lookup.phone)) &&
               ["profile", "extension"].includes(p.record_type) && (p.has_email || p.has_phone || p.has_resume || p.has_source_document)) {
      contact = `<button class="reveal-btn" data-data-reveal="${esc(p.provider_id)}"><i class="fas fa-unlock-keyhole"></i>Reveal</button>`;
    } else if (lookup && lookup.status === "completed") {
      contact = [lookup.email ? `<a href="mailto:${esc(lookup.email)}">${esc(lookup.email)}</a>` : "",
                 lookup.phone ? `<a href="tel:${esc(lookup.phone)}">${esc(lookup.phone)}</a>` : ""].filter(Boolean).join("<br>") || "—";
    } else {
      const pending = lookup && ["queued","processing"].includes(lookup.status);
      const label = pending ? "Searching…" : lookup && ["failed","not_found"].includes(lookup.status) ? "Try again" : "Find contact";
      contact = S.features.contact_lookup && p.record_type !== "extension"
        ? `<button class="reveal-btn" data-data-lookup="${esc(p.source_record_key)}" ${pending ? "disabled" : ""}><i class="fas fa-magnifying-glass"></i>${label}</button>`
        : '<span class="cell-none">No contact on file</span>';
    }
    const documentLabel = p.has_source_document ? "View source file" : "View résumé";
    const resume = (p.has_resume || p.has_source_document)
      ? (unlocked || (lookup && lookup.status === "completed") || isAdmin()
          ? `<button class="btn ghost small" data-data-resume="${esc(p.provider_id)}">${documentLabel}</button>`
          : `<span class="muted">Reveal to view</span>`)
      : '<span class="cell-none">No résumé</span>';
    if (inSearch){
      const type = p.record_type === "license" ? "License" : p.record_type === "extension" ? "Extension" : "Profile";
      const detail = [type, p.npi_number && `NPI ${p.npi_number}`].filter(Boolean).join(" · ");
      return `<tr data-data-key="${esc(p.source_record_key)}">
        <td><div class="cell-user"><input type="checkbox" class="data-row-check" data-data-pick="${esc(p.source_record_key)}" ${S.dataSelected.has(p.source_record_key) ? "checked" : ""} aria-label="Select ${esc(name)} in Data">
          <div><div class="cell-name">${esc(name)}${nameLocked ? '<i class="fas fa-lock name-lock" aria-label="Full name locked"></i>' : ""}</div>
          <div class="cell-sub">${esc(detail)}</div></div></div></td>
        <td>${esc(p.specialty || p.job_category || "Not listed")}
          <div class="cell-sub">${esc(p.credential || p.profession || p.license_type)}</div></td>
        <td>${esc(loc || "Not listed")}</td><td>${resume}</td><td>${contact}</td>
      </tr>`;
    }
    const source = {profile:"Profile",license:"License",extension:"Extension"}[p.record_type] || "Record";
    const location = [p.city,p.state_code].filter(Boolean).join(", ");
    const title = p.credential || p.profession || p.license_type;
    const specialty = p.specialty || p.job_category;
    const sub = p.specialty && p.job_category !== p.specialty ? p.job_category : "";
    const initialsText = name === "Name unavailable" ? "?" : name.split(/\s+/).map(w => w[0]).slice(0,2).join("").toUpperCase();
    let file = resume;
    if ((p.has_resume || p.has_source_document) && !unlocked && !isAdmin() && lookup?.status !== "completed"){
      file = `<span class="dd-file${p.has_source_document ? " source" : ""}" title="Reveal this record to view the file"><i class="far fa-file-lines" aria-hidden="true"></i>${p.has_source_document ? "Source file" : "On file"}</span>`;
    }
    const key = esc(p.source_record_key);
    return `<tr data-row data-data-key="${key}">
      <td><input class="data-row-check" type="checkbox" data-data-pick="${key}" ${S.dataSelected.has(p.source_record_key) ? "checked" : ""} aria-label="Select ${esc(name)}"></td>
      <td><div class="cell-user"><span class="pd-initials" aria-hidden="true">${nameLocked ? '<i class="fas fa-user" aria-hidden="true"></i>' : esc(initialsText)}</span>
        <div class="cell-id"><strong>${esc(name)}${nameLocked ? '<i class="fas fa-lock name-lock" title="Full name locked" aria-label="Full name locked"></i>' : ""}</strong>
        ${title ? `<small>${esc(title)}</small>` : ""}${p.npi_number ? `<small>NPI ${esc(p.npi_number)}</small>` : ""}</div></div></td>
      <td>${esc(specialty || "Not listed")}${sub ? `<small>${esc(sub)}</small>` : ""}</td>
      <td>${esc(location || (p.zip_code ? "" : "Not listed"))}${p.zip_code ? `<small>${esc(p.zip_code)}</small>` : ""}</td>
      <td><span class="dd-source-label ${esc(p.record_type)}">${source}</span></td>
      <td>${file}</td><td>${contact}</td>
    </tr>`;
  }
  function renderDataPager(data){
    const page = S.dataBack.length + 1;
    $$("#page-data .pd-pager").forEach(pager => {
      pager.innerHTML = !data.items.length && page === 1 ? "" : `<span>Page ${page}</span>
        <button type="button" aria-label="Previous page" ${page === 1 ? "disabled" : ""}><i class="fas fa-chevron-left"></i></button>
        <button type="button" aria-label="Next page" ${data.has_next && data.next_cursor ? "" : "disabled"}><i class="fas fa-chevron-right"></i></button>`;
      pager.querySelectorAll("button").forEach((button,i) => button.onclick = () => {
        if (i) { S.dataBack.push(S.dataCursor); S.dataCursor = data.next_cursor; }
        else S.dataCursor = S.dataBack.pop() || "";
        loadData();
        $("#dd-results").scrollIntoView({block:"start"});
      });
    });
  }
  async function loadData(){
    if (!isRecruiter()) return;
    const seq = ++S.dataRequest;
    if (S.dataAbort) S.dataAbort.abort();
    S.dataAbort = new AbortController();
    paintDataFilters();
    const status = $("#data-loading-status"), grid = $("#data-grid");
    $$("#page-data .pd-pager").forEach(p => p.replaceChildren());
    $("#data-count").textContent = "";
    S.dataLastItems = [];
    renderDataBulkActions();
    if (S.dataFilters.q && [...S.dataFilters.q].filter(ch => /[\p{L}\p{N}]/u.test(ch)).length < 2) {
      grid.removeAttribute("aria-busy");
      status.classList.add("hidden");
      grid.innerHTML = emptyRow(DATA_COLS, "Keep typing", "Enter a credential or at least three letters.", "fa-search");
      return;
    }
    grid.setAttribute("aria-busy","true");
    grid.innerHTML = loadingRow(DATA_COLS, "Loading records…");
    status.classList.remove("hidden");
    const params = new URLSearchParams({limit:"40"});
    Object.entries(S.dataFilters).forEach(([key,value]) => { if (value) params.set(key,value); });
    if (S.dataCursor) params.set("cursor", S.dataCursor);
    try {
      const d = await getWithSignal("/api/data-directory?" + params, S.dataAbort.signal);
      if (seq !== S.dataRequest) return;
      S.dataLastItems = d.items;
      grid.innerHTML = d.items.length ? d.items.map(dataRow).join("") :
        emptyRow(DATA_COLS, "No matching records", "Try a different source or remove a filter.", "fa-database");
      renderDataBulkActions();
      if (d.items.length) restoreDataLookupStatuses(d.items);
      $("#data-count").textContent = `${d.items.length} record${d.items.length === 1 ? "" : "s"}${d.has_next || S.dataBack.length ? " on this page" : ""}`;
      renderDataPager(d);
    } catch(e) {
      if (seq !== S.dataRequest || e.name === "AbortError") return;
      if (e.status === 422) {
        grid.innerHTML = emptyRow(DATA_COLS, "Check your search", e.message, "fa-search");
        return;
      }
      grid.innerHTML = stateRow(DATA_COLS, errorState("Couldn’t load records", "Check your connection and try again.") +
        '<button type="button" class="pd-retry" id="data-retry">Retry search</button>');
      $("#data-retry").onclick = loadData;
    } finally {
      if (seq === S.dataRequest) {
        grid.removeAttribute("aria-busy");
        status.classList.add("hidden");
      }
    }
  }

  function dataFiltersChanged(){
    S.dataCursor = ""; S.dataBack = [];
    loadData();
  }
  async function revealData(id){
    try {
      const extensionId = id.startsWith("extension:") ? id.slice("extension:".length) : null;
      const endpoint = extensionId
        ? `/api/data-directory/extension/contact/${encodeURIComponent(extensionId)}`
        : `/api/data-directory/contact/${encodeURIComponent(id)}`;
      const d = await post(endpoint, {});
      S.dataUnlocked.set(id,d);
      repaintDataRows();
      if (d.credits_remaining != null) refreshCredits();
    } catch(e) { toast(e.message || "Could not reveal this record.", {kind:"err"}); }
  }
  async function viewDataResume(id){
    if (id.startsWith("extension:")) {
      const tab = window.open("about:blank", "_blank");
      try {
        const d = await get(`/api/data-directory/extension/resume/${encodeURIComponent(id.slice("extension:".length))}`);
        if (tab) tab.location.href = d.url; else window.location.href = d.url;
      } catch(e) {
        if (tab) tab.close();
        toast(e.message || "Could not open résumé.", {kind:"err"});
      }
      return;
    }
    $("#modal-root").innerHTML = `<div class="modal"><div class="modal-card resume-modal dd-resume-dialog" role="dialog" aria-modal="true" aria-label="Candidate document"><div class="modal-head"><strong>Document</strong><button class="icon-btn" data-close-modal aria-label="Close document"><i class="fas fa-xmark"></i></button></div><div class="modal-body">${loading("Loading document…")}</div></div></div>`;
    const dialog = $("#modal-root .dd-resume-dialog");
    try {
      const d = await get(`/api/data-directory/resume/${encodeURIComponent(id)}`);
      if (!dialog.isConnected) return;
      dialog.querySelector(".modal-head strong").textContent = d.name || "Candidate document";
      dialog.querySelector(".modal-body").innerHTML = renderResume(d, {showAi:false});
      if (d.original_url) {
        const original = document.createElement("a");
        original.className = "btn ghost small";
        original.textContent = "Open original";
        original.href = d.original_url;
        original.target = "_blank";
        original.rel = "noopener noreferrer";
        dialog.querySelector(".modal-head").insertBefore(original, dialog.querySelector("[data-close-modal]"));
      }
      wireResumeNav();
    } catch(e) {
      dialog.querySelector(".modal-body").innerHTML = `<div style="padding:24px">${esc(e.message || "Could not load document.")}</div>`;
    }
  }
  function refreshAiDataRows(){
    $$("#ai-thread tr[data-data-key]").forEach(row => {
      const item = S.aiDataCards.get(row.dataset.dataKey);
      if (!item) return;
      const body = document.createElement("tbody");
      body.innerHTML = renderDataRow(item, true);
      row.replaceWith(body.firstElementChild);
    });
  }
  function repaintDataRows(){
    if (S.dataLastItems.length){
      $("#data-grid").innerHTML = S.dataLastItems.map(dataRow).join("");
    }
    renderDataBulkActions();
    refreshAiDataRows();
  }
  function eligibleDataKeys(){
    return [...S.dataSelected].filter(k => !k.startsWith("extension:") &&
      !["queued","processing","completed"].includes(S.dataLookupJobs.get(k)?.status));
  }
  function renderDataBulkActions(){
    $$("[data-data-pick]").forEach(box => { box.checked = S.dataSelected.has(box.dataset.dataPick); });
    const count = S.dataSelected.size, all = $("#data-select-all");
    const checked = S.dataLastItems.filter(p => S.dataSelected.has(p.source_record_key)).length;
    all.disabled = !S.dataLastItems.length;
    all.checked = !all.disabled && checked === S.dataLastItems.length;
    all.indeterminate = !all.checked && checked > 0;
    $("#dd-bulk").hidden = !count;
    const eligible = eligibleDataKeys();
    $("#data-bulk-count").textContent = count + " selected" + (count > checked ? " · " + (count - checked) + " off this page" : "") +
      (eligible.length > 50 && S.features.contact_lookup ? " · Choose up to 50 for lookup" : "");
    const button = $("#data-bulk-find-contact");
    button.disabled = eligible.length > 50;
    button.classList.toggle("hidden", !S.features.contact_lookup || !eligible.length);
    button.innerHTML = '<i class="fas fa-magnifying-glass"></i>Find contacts (' + eligible.length + ')';
  }
  async function findDataContacts(keys){
    keys = [...new Set(keys)];
    if (!keys.length || keys.length > 50) return toast("Select between 1 and 50 records.", {kind:"err"});
    keys.forEach(key => S.dataLookupJobs.set(key,{status:"queued"}));
    repaintDataRows();
    try {
      const queued = await post("/api/data-directory/contacts/lookup", {record_keys:keys});
      const jobs = queued.jobs || [];
      jobs.forEach(job => S.dataLookupJobs.set(job.record_key,job));
      repaintDataRows();
      toast(`${jobs.length} contact search${jobs.length === 1 ? "" : "es"} added to the queue.`, {kind:"info"});
      pollDataLookupJobs(jobs);
    } catch(e) {
      keys.forEach(key => S.dataLookupJobs.delete(key));
      repaintDataRows();
      toast(e.message || "Contact search could not start.", {kind:"err"});
    }
  }
  async function restoreDataLookupStatuses(items){
    try {
      const keys = items.filter(p => p.record_type !== "extension").map(p => p.source_record_key).join(",");
      if (!keys) return;
      const response = await get(`/api/data-directory/contacts/lookup/records?record_keys=${encodeURIComponent(keys)}`);
      (response.jobs || []).forEach(job => S.dataLookupJobs.set(job.record_key,job));
      repaintDataRows();
      pollDataLookupJobs(response.jobs || []);
    } catch(e) { /* A failed status refresh must not block the directory. */ }
  }
  async function pollDataLookupJobs(jobs){
      const remaining = new Set(jobs.filter(j => ["queued","processing"].includes(j.status))
        .map(j => j.job_id).filter(id => !S.dataLookupPolling.has(id)));
      const claimed = [...remaining];
      remaining.forEach(id => S.dataLookupPolling.add(id));
      try { while (remaining.size){
        await new Promise(resolve => setTimeout(resolve,2500));
        let response;
        try { response = await get(`/api/data-directory/contacts/lookup/status?job_ids=${encodeURIComponent([...remaining].join(","))}`); }
        catch(e) { continue; }
        (response.jobs || []).forEach(job => {
          S.dataLookupJobs.set(job.record_key,job);
          if (!["queued","processing"].includes(job.status)) remaining.delete(job.job_id);
        });
        repaintDataRows();
      }} finally { claimed.forEach(id => S.dataLookupPolling.delete(id)); }
      refreshCredits();
  }
  function eligibleDirectoryLookupNpis(){
    return [...S.selected].filter(id => {
      const p = S.providerCards.get(id);
      const status = S.directoryContacts.get(id)?.status;
      return p && p.npi === id && status !== "completed" && !["queued","processing"].includes(status);
    });
  }
  function renderProviderBulkActions(){
    const label = $("#provider-bulk-count"), button = $("#provider-bulk-find-contact"), clear = $("#provider-bulk-clear");
    if (!label || !button || !clear) return;
    const selected = [...S.selected].filter(id => { const p = S.providerCards.get(id); return p && p.npi === id; });
    $("#pd-bulk").hidden = !selected.length;
    const all = $("#provider-select-all"), boxes = $$("#providers-grid .row-check");
    all.disabled = !boxes.length;
    all.checked = boxes.length > 0 && boxes.every(b => b.checked);
    all.indeterminate = !all.checked && boxes.some(b => b.checked);
    const eligible = eligibleDirectoryLookupNpis();
    button.disabled = eligible.length > 20;
    label.textContent = selected.length + " selected" + (eligible.length > 20 && S.features.contact_lookup ? " · Choose up to 20 for contact lookup" : "");
    button.classList.toggle("hidden", !S.features.contact_lookup || !eligible.length);
    button.innerHTML = `<i class="fas fa-magnifying-glass"></i>Find contacts${eligible.length ? ` (${eligible.length})` : ""}`;
    clear.classList.toggle("hidden", !selected.length);
  }
  async function lookupDirectoryContact(npi){ return queueDirectoryContactLookups([npi]); }
  async function queueDirectoryContactLookups(npis){
    npis = [...new Set(npis || [])];
    if (!npis.length || npis.length > 20) return toast("Select between 1 and 20 providers.", {kind:"err"});
    npis.forEach(npi => {
      S.directoryContacts.set(npi, {status:"queued"});
      refreshAiCard(npi);
    });
    if (S.providerLastData?.items.some(p => npis.includes(p.npi))) renderProviderPage(S.providerLastData);
    try {
      const employerId = S.employer && S.employer.employer_id;
      const queuePath = "/api/provider-directory/contacts/lookup"
        + (employerId ? `?employer_id=${encodeURIComponent(employerId)}` : "");
      const queued = await post(queuePath, {npis});
      const jobs = queued.jobs || [];
      if (!jobs.length) throw new Error("No contact searches were queued.");
      jobs.forEach(job => S.directoryContacts.set(job.npi, job));
      npis.forEach(refreshAiCard);
      if (S.providerLastData) renderProviderPage(S.providerLastData);
      toast(`${jobs.length} contact search${jobs.length === 1 ? "" : "es"} added to the queue. You can keep working.`,
        {title:"Contact search queued", kind:"info", ms:10000});
      const remaining = new Set(jobs.filter(j => ["queued","processing"].includes(j.status)).map(j => j.job_id));
      let hasCompleted = jobs.some(j => j.status === "completed");
      while (remaining.size){
        await new Promise(resolve => setTimeout(resolve, 2500));
        let latest;
        try {
          latest = await get(`/api/provider-directory/contacts/lookup/status?job_ids=${encodeURIComponent([...remaining].join(","))}`);
        } catch(e) { continue; }
        for (const job of latest.jobs || []){
          S.directoryContacts.set(job.npi, job);
          if (job.status === "completed") hasCompleted = true;
          if (!["queued","processing"].includes(job.status)) remaining.delete(job.job_id);
        }
        npis.forEach(refreshAiCard);
        if (S.providerLastData) renderProviderPage(S.providerLastData);
      }
      if (jobs.length === 1){
        const done = S.directoryContacts.get(npis[0]);
        if (done && done.status === "completed") {
          toast("Contact found and unlocked.", {title:"Contact found"});
        } else {
          toast((done && done.detail) || "No contact found. Select Try again to repeat the lookup.",
            {title:"Lookup did not complete", kind:"err", ms:9000});
        }
      } else {
        const finished = jobs.map(job => S.directoryContacts.get(job.npi));
        const foundCount = finished.filter(job => job && job.status === "completed").length;
        const retryCount = finished.filter(job => job && ["failed","not_found"].includes(job.status)).length;
        toast(`${foundCount} contacts found; ${retryCount} need another try.`,
          {title:"Contact searches finished", kind:retryCount ? "info" : "success", ms:10000});
      }
      if (hasCompleted) refreshCredits();
    } catch(e){
      npis.forEach(npi => S.directoryContacts.set(npi, {status:"failed", detail:e.message || "Lookup failed. Try again."}));
      npis.forEach(refreshAiCard);
      if (S.providerLastData) renderProviderPage(S.providerLastData);
      toast(e.message || "Could not queue contact searches. Try again.", {title:"Lookup failed", kind:"err"});
    }
  }
  async function bulkLookupDirectoryContacts(){
    const npis = eligibleDirectoryLookupNpis();
    if (!npis.length) return toast("Select providers that do not have a completed contact lookup.", {kind:"err"});
    if (npis.length > 20) return toast("Find contacts supports up to 20 providers at a time.", {kind:"err"});
    const ok = await confirmDialog({
      title:`Find contacts for ${npis.length} providers?`,
      body:"Searches run in a queue. Each successful match uses one reveal credit; searches that find nothing are free.",
      confirm:"Queue searches",
    });
    if (ok) queueDirectoryContactLookups(npis);
  }
  function clearSelection(){
    S.selected.clear();
    $$(".row-check").forEach(b => { b.checked = false; });
    $$("tr.is-selected").forEach(r => r.classList.remove("is-selected"));
    renderBulkBar();
    const all = $("#provider-select-all"); if (all) all.checked = false;
    renderProviderBulkActions();
  }
  async function bulkAddToPool(){
    const ids = [...S.selected];
    if (!ids.length) return;
    await addMatchesToPool(ids);      // same pool picker the sourcing page uses
    clearSelection();
  }
  function eligibleLookupIds(){
    return [...S.selected].filter(id => {
      const p = S.providerCards.get(id);
      return p && !(p.has_email || p.has_phone || p.email || p.phone);
    });
  }
  async function bulkLookupContacts(){
    const ids = eligibleLookupIds();
    if (!ids.length) return toast("Select candidates with no contact details.", {kind:"err"});
    if (ids.length > 20) return toast("Find contacts supports up to 20 candidates at a time.", {kind:"err"});
    const ok = await confirmDialog({
      title:`Find contacts for ${ids.length} candidates?`,
      body:`The searches will run in a queue. Each successful match uses one reveal credit; searches that find nothing are free. They may take several minutes if the queue is busy.`,
      confirm:"Queue searches",
    });
    if (ok) queueContactLookups(ids);
  }

  async function bulkRevealContacts(){
    const ids = [...S.selected];
    if (!ids.length) return;
    const unrevealed = ids.filter(id => !S.releasedContacts.has(id));
    if (!unrevealed.length) {
      toast("All selected contacts are already revealed.", {kind:"info"});
      clearSelection();
      return;
    }
    if (!window.confirm(`Reveal ${unrevealed.length} selected contact${unrevealed.length === 1 ? "" : "s"}? This uses ${unrevealed.length} credit${unrevealed.length === 1 ? "" : "s"}.`)) return;
    const button = $("#bulk-reveal");
    const original = button ? button.innerHTML : "";
    if (button) {
      button.disabled = true;
      button.innerHTML = '<span class="spinner sm"></span>Revealing…';
    }
    try {
      const result = await post("/api/profiles/contact-release/bulk", {profile_ids:ids});
      (result.items || []).forEach(released => {
        S.releasedContacts.set(released.profile_id, released);
        if (S.providerCards.has(released.profile_id)) {
          S.providerCards.set(released.profile_id, {...S.providerCards.get(released.profile_id), ...released});
        }
        if (S.providerLastData) {
          const items = S.providerLastData.items || [];
          const index = items.findIndex(item => item.profile_id === released.profile_id);
          if (index >= 0) items[index] = {...items[index], ...released};
        }
      });
      if (S.providerLastData) renderProviderPage(S.providerLastData);
      clearSelection();
      refreshCredits();
      toast(`${result.newly_released || 0} contact${result.newly_released === 1 ? "" : "s"} revealed. ${result.credits_charged || 0} credit${result.credits_charged === 1 ? "" : "s"} used.`, {kind:"ok"});
    } catch(e) {
      toast(e.message || "The selected contacts could not be revealed.", {title:"Bulk reveal failed", kind:"err"});
    } finally {
      if (button) {
        button.disabled = false;
        button.innerHTML = original;
      }
    }
  }

  // --- Candidate matching (sourcing for a req) -----------------------------
  function scoreCell(c){
    const s = c.score_total, cls = s >= 85 ? "hi" : s < 70 ? "low" : "";
    const b = c.score_breakdown || {};
    return `<div class="score-cell">
        <span class="score-num">${s.toFixed(0)}</span>
        <span class="score-bar"><i class="${cls}" style="width:${Math.max(0, Math.min(100, s))}%"></i></span>
      </div>
      <div class="score-parts">
        <span class="score-part">skills ${Math.round(b.skills || 0)}</span>
        <span class="score-part">exp ${Math.round(b.experience || 0)}</span>
        <span class="score-part">loc ${Math.round(b.location || 0)}</span>
        <span class="score-part">pay ${Math.round(b.pay || 0)}</span>
      </div>`;
  }
  function matchRow(c){
    // Reuse the directory's card shape so Resume / Reveal / Save all work here.
    S.providerCards.set(c.profile_id, {
      profile_id:c.profile_id, masked_name:c.name, initials:c.initials,
      is_released:c.is_released, specialty:c.specialty, profession_type:c.title,
      city:c.city, state_code:c.state_code, years_experience:c.years_experience,
      has_email:true, has_phone:true
    });
    const loc = c.location || "—";
    return `<tr data-row="${c.profile_id}">
      <td><span class="match-rank">#${c.rank}</span></td>
      <td>
        <div class="cell-user">
          <span class="avatar">${esc(c.initials || "?")}</span>
          <div class="cell-id">
            <div class="cell-name">${esc(c.name)}${c.is_released ? "" : `<i class="fas fa-lock name-lock" title="Reveal contact to see the full name"></i>`}</div>
            <div class="cell-sub">${esc(c.specialty || c.title || "Provider")}</div>
          </div>
        </div>
      </td>
      <td>${scoreCell(c)}</td>
      <td><div class="match-reason">${esc(c.match_reason || "")}</div></td>
      <td>${c.years_experience ? `${esc(c.years_experience)} yrs` : `<span class="cell-none">—</span>`}</td>
      <td>${esc(loc)}</td>
      <td class="td-actions">
        <button class="btn small" data-resume="${c.profile_id}" title="View resume"><i class="fas fa-file-lines"></i></button>
        <button class="btn small${(S.poolMembership.get(c.profile_id) || []).length ? " saved" : ""}" data-pool-save="${c.profile_id}" title="Save to a talent pool"><i class="fas fa-layer-group"></i></button>
      </td>
    </tr>`;
  }

  // --- Applicant review (recruiter) ----------------------------------------
  // Who actually applied to a role, versus sourceForJob's cold ranking of the
  // whole directory. Applying reveals the candidate to this employer, so their
  // real name and contact are shown here.
  const APPLICANT_STATUS_LABEL = {
    applied:"Applied", screening:"Screening", interview:"Interview",
    offer:"Offer", hired:"Hired", rejected:"Rejected", withdrawn:"Withdrawn"};

  async function reviewApplicants(jobId){
    S.applicantsJobId = jobId;
    const job = (S.jobsById && S.jobsById.get(jobId)) || null;
    showPage("applicants");
    $("#applicants-title").textContent = job ? job.title : "Applicants";
    $("#applicants-sub").textContent = "Loading applicants…";
    const box = $("#applicants-body");
    box.innerHTML = loading("Loading applicants…");
    try {
      const d = await get(`/api/jobs/${jobId}/applicants`);
      renderApplicants(d);
    } catch(e) {
      box.innerHTML = e.status === 403
        ? `<div class="match-empty"><i class="fas fa-lock"></i><h3>Not your role</h3>
           <p>You can only review applicants for jobs your organisation posted.</p></div>`
        : errorState("Could not load applicants");
    }
  }

  function renderApplicants(d){
    const box = $("#applicants-body");
    const items = d.items || [];
    if (d.job) $("#applicants-title").textContent = d.job.title;
    $("#applicants-sub").textContent = items.length
      ? `${items.length} applicant${items.length === 1 ? "" : "s"} · ` +
        Object.entries(d.by_status).map(([s,c]) => `${c} ${APPLICANT_STATUS_LABEL[s] || s}`).join(" · ")
      : "No applicants yet";
    if (!items.length){
      box.innerHTML = `<div class="match-empty"><i class="fas fa-inbox"></i>
        <h3>No applicants yet</h3>
        <p>When candidates apply to this role they appear here, with their
           details and where each one stands. Source the directory to invite
           candidates to apply.</p>
        <button class="btn primary" data-source="${esc(d.job ? d.job.job_id : "")}"><i class="fas fa-bolt"></i>Source candidates</button></div>`;
      return;
    }
    box.innerHTML = `<div class="applicant-list">${items.map(applicantCard).join("")}</div>`;
    // Stage changes move a candidate through the pipeline and notify them.
    $$("#applicants-body [data-app-stage]").forEach(sel => sel.onchange = async () => {
      const id = sel.dataset.appStage, status = sel.value;
      sel.disabled = true;
      try {
        await patch(`/api/applications/${id}/stage`, {status});
        toast(`Moved to ${APPLICANT_STATUS_LABEL[status] || status}.`, {title:"Applicant updated"});
        reviewApplicants(S.applicantsJobId);
      } catch(e) {
        sel.disabled = false;
        toast(e.message || "That did not work.", {title:"Could not update", kind:"err"});
      }
    });
  }

  function applicantCard(a){
    const meta = [a.profession_type, a.specialty,
                  a.years_experience != null ? `${a.years_experience} yrs` : "",
                  a.location].filter(Boolean).join(" · ");
    const contact = [
      a.email ? `<a href="mailto:${esc(a.email)}"><i class="fas fa-envelope"></i>${esc(a.email)}</a>` : "",
      a.phone ? `<a href="tel:${esc(a.phone)}"><i class="fas fa-phone"></i>${esc(a.phone)}</a>` : "",
    ].filter(Boolean).join("");
    const options = [...(a.stages || []), "rejected"].map(s =>
      `<option value="${esc(s)}"${a.status === s ? " selected" : ""}>${esc(APPLICANT_STATUS_LABEL[s] || s)}</option>`).join("");
    const pillCls = a.status === "hired" ? "ok" : a.is_closed ? "no" : "";
    return `<div class="applicant-card">
      <div class="app-head">
        <h3>${esc(a.name)}</h3>
        <span class="status-pill ${pillCls}">${esc(APPLICANT_STATUS_LABEL[a.status] || a.status)}</span>
        <span class="spacer"></span>
        <span class="muted small">applied ${esc(shortTime(a.applied_at))}</span>
      </div>
      <div class="app-meta">${esc(meta || "Details not listed")}</div>
      ${contact ? `<div class="applicant-contact">${contact}</div>` : ""}
      ${a.cover_letter ? `<details class="applicant-cover"><summary>Cover letter</summary><p>${esc(a.cover_letter)}</p></details>` : ""}
      <div class="applicant-actions">
        ${a.is_closed
          ? `<span class="muted small">This application is ${esc(APPLICANT_STATUS_LABEL[a.status] || a.status).toLowerCase()}.</span>`
          : `<label class="applicant-stage">Stage
              <select class="input small" data-app-stage="${esc(a.application_id)}">${options}</select></label>`}
        ${a.resume_url ? `<button class="btn small" data-resume="${esc(a.profile_id)}"><i class="fas fa-file-lines"></i>Resume</button>` : ""}
        <button class="btn small primary" data-message="${esc(a.profile_id)}"><i class="fas fa-comment-dots"></i>Message</button>
      </div>
    </div>`;
  }

  async function sourceForJob(jobId){
    const job = (S.jobsById && S.jobsById.get(jobId)) || null;
    S.matchJobId = jobId;
    showPage("matching");
    $("#match-title").textContent = job ? job.title : "Sourcing";
    $("#match-sub").textContent = job
      ? [job.city, job.state_code].filter(Boolean).join(", ") || "Ranked candidates for this role"
      : "Ranked candidates for this role";
    const box = $("#match-body");
    box.innerHTML = loading("Scoring candidates against this role...");
    try {
      const r = await post("/api/matching/run", {job_id: jobId, top_n: 50});
      S.matchRun = r;
      renderMatches(r);
    } catch(e) {
      box.innerHTML = `<div class="match-empty"><i class="fas fa-triangle-exclamation"></i>
        <h3>Could not score this role</h3><p>${esc(e.message || "")}</p></div>`;
    }
  }

  function renderMatches(r){
    const box = $("#match-body"), s = r.summary || {}, list = r.candidates || [];
    if (!list.length){
      box.innerHTML = `<div class="match-empty"><i class="fas fa-user-slash"></i>
        <h3>No candidates matched</h3>
        <p>This role has no license or specialty on file yet, or no provider in the
           database fits it. Try a role with a clearer title.</p></div>`;
      return;
    }
    box.innerHTML = `
      <div class="match-summary">
        <div class="match-stat tier-hi"><b>${s.excellent_90plus || 0}</b><span>Excellent 90+</span></div>
        <div class="match-stat tier-mid"><b>${s.great_80_89 || 0}</b><span>Great 80-89</span></div>
        <div class="match-stat tier-low"><b>${s.good_70_79 || 0}</b><span>Good 70-79</span></div>
        <div class="match-stat"><b>${(s.avg_score || 0).toFixed(1)}</b><span>Avg score</span></div>
        <div class="match-stat"><b>${s.total || 0}</b><span>Ranked</span></div>
      </div>
      <div class="match-actions">
        <button class="btn primary" id="match-to-pool"><i class="fas fa-layer-group"></i>Add top 20 to a pool</button>
        <span class="match-spec">Scored on <b>skills</b>, <b>experience</b>, <b>location</b> and <b>pay</b>.</span>
      </div>
      <div class="table-wrap"><table class="table">
        <thead><tr><th></th><th>Candidate</th><th>Match score</th><th>Why</th><th>Experience</th><th>Location</th><th class="th-actions"></th></tr></thead>
        <tbody>${list.map(matchRow).join("")}</tbody>
      </table></div>`;
    $("#match-to-pool").onclick = () => addMatchesToPool(list.slice(0, 20).map(c => c.profile_id));
    refreshPoolMembership(list.map(c => c.profile_id));
  }

  async function addMatchesToPool(profileIds){
    if (!profileIds.length) return;
    if (!S.pools.length){
      try { S.pools = (await get("/api/pools")).items || []; } catch(e) { S.pools = []; }
    }
    // Picking a pool by typing its number in a list was the worst of the
    // prompt flows — this is a dropdown of real pools, with "new" as an option.
    const options = [...S.pools.map(p => [p.pool_id, p.name + " (" + p.member_count + ")"]),
                     ["__new__", "+ Create a new pool"]];
    const v = await formDialog({
      title: "Add " + profileIds.length + " candidate"
             + (profileIds.length === 1 ? "" : "s") + " to a pool",
      submit: "Add to pool",
      fields: [
        {name:"pool_id", label:"Pool", type:"select", options, wide:true},
        {name:"new_name", label:"New pool name", hint:"only if creating one", wide:true},
      ],
    });
    if (!v) return;
    try {
      let pool = S.pools.find(p => p.pool_id === v.pool_id);
      if (!pool){
        if (!v.new_name) return toast("Give the new pool a name.", {kind:"err"});
        pool = await post("/api/pools", {name: v.new_name, color:"blue"});
        S.pools.unshift(pool);
      }
      const res = await post(`/api/pools/${pool.pool_id}/members`, {profile_ids: profileIds});
      profileIds.forEach(pid => S.poolMembership.set(pid,
        [...new Set([...(S.poolMembership.get(pid) || []), pool.pool_id])]));
      paintPoolButtons();
      toast("Added " + res.added + " candidate" + (res.added === 1 ? "" : "s")
            + (res.skipped ? " (" + res.skipped + " already there)." : "."),
            {title: pool.name});
    } catch(e) {
      toast(e.status === 409 ? "You already have a pool with that name." : e.message,
            {kind:"err"});
    }
  }

  // --- Talent pools --------------------------------------------------------
  const poolView = {query:"", visibility:"", sort:"recent"};
  function poolVisibility(p){
    const team = p.visibility === "team";
    return `<span class="tp-access"><i class="fas fa-${team ? "users" : "lock"}" aria-hidden="true"></i>${team ? "Team" : "Private"}</span>`;
  }
  function poolEmpty(icon, title, hint, action="", label=""){
    return `<div class="tp-empty"><i class="fas fa-${icon}" aria-hidden="true"></i>
      <strong>${esc(title)}</strong><p>${esc(hint)}</p>
      ${action ? `<button type="button" class="tp-btn" id="${action}">${esc(label)}</button>` : ""}</div>`;
  }
  function poolCard(p){
    const id = esc(p.pool_id), total = p.member_count;
    const stages = ATS_STAGES.map(s => ({name:dashStages[s][0], color:dashStages[s][1], n:p.stages?.[s] || 0}));
    const title = stages.map(s => s.name + " " + s.n).join(", ");
    const color = [...p.pool_id].reduce((n,c) => n + c.charCodeAt(0),0) % 5;
    return `<article class="tp-card">
      <div class="tp-card-head">
        <span class="tp-folder tp-color-${color}"><i class="fas fa-folder" aria-hidden="true"></i></span>
        ${poolVisibility(p)}
        <details class="tp-menu"><summary aria-label="Manage ${esc(p.name)}"><i class="fas fa-ellipsis"></i></summary>
          <div><button type="button" data-pool-edit="${id}"><i class="fas fa-pen"></i>Edit pool</button>
          <button type="button" data-pool-del="${id}"><i class="far fa-trash-can"></i>Delete pool</button></div>
        </details>
      </div>
      <h2><button type="button" data-pool="${id}">${esc(p.name)}</button></h2>
      <div class="tp-info">
        ${p.job_title ? `<div class="tp-job"><i class="fas fa-briefcase" aria-hidden="true"></i>${esc(p.job_title)}</div>` : ""}
        ${p.description ? `<p>${esc(p.description)}</p>` : ""}
      </div>
      <div class="tp-total"><span><b>${total.toLocaleString()}</b> candidate${total === 1 ? "" : "s"}</span><i class="fas fa-arrow-right" aria-hidden="true"></i></div>
      <div class="tp-strip" title="${title}" aria-hidden="true">${stages.filter(s=>s.n).map(s =>
        `<span style="background:${s.color};flex:${Number(s.n)}"></span>`).join("")}</div>
      <div class="tp-key">${total ? stages.map(s => `<span><i style="background:${s.color}"></i>${s.name} <b>${s.n}</b></span>`).join("") :
        '<p>Open this pool to add candidates.</p>'}</div>
    </article>`;
  }
  function renderPoolCards(){
    const q = clean(poolView.query).toLowerCase();
    const pools = S.pools.filter(p => (!poolView.visibility || p.visibility === poolView.visibility) &&
      [p.name,p.description,p.job_title].some(v => clean(v).toLowerCase().includes(q)));
    if (poolView.sort === "size") pools.sort((a,b) => b.member_count - a.member_count);
    if (poolView.sort === "name") pools.sort((a,b) => a.name.localeCompare(b.name));
    $$("#tp-visibility button").forEach(b => b.setAttribute("aria-pressed",String(b.dataset.scope === poolView.visibility)));
    $("#tp-grid").innerHTML = pools.length ? pools.map(poolCard).join("") :
      poolEmpty("magnifying-glass","No matching pools","Try another pool name, job or visibility.","tp-reset","Clear filters");
    $("#tp-match-count").textContent = pools.length + (pools.length === 1 ? " pool" : " pools");
    const reset = $("#tp-reset");
    if (reset) reset.onclick = () => {
      poolView.query = poolView.visibility = "";
      $("#tp-search").value = "";
      renderPoolCards();
      $("#tp-search").focus();
    };
  }
  function poolMode(detail){
    $("#tp-head").hidden = detail;
    $("#page-pools").setAttribute("aria-labelledby", detail ? "tp-detail-title" : "tp-title");
    $("#page-pools").classList.toggle("tp-detail", detail);
  }
  function setupPoolNavigation(){
    $("#tp-home").onclick = () => showPage("dashboard");
    $("#tp-index").onclick = loadPools;
    document.addEventListener("click", e => {
      $$(".tp-menu[open]").forEach(m => { if (!m.contains(e.target)) m.open = false; });
    });
    $("#page-pools").onkeydown = e => {
      if (e.key !== "Escape") return;
      const menu = e.target.closest(".tp-menu");
      if (menu) { menu.open = false; menu.querySelector("summary").focus(); }
    };
  }
  async function loadPools(){
    const box = $("#pools-body");
    S.activePool = null;
    const seq = ++S.poolsReq;
    poolMode(false);
    $("#pools-sub").removeAttribute("title");
    box.innerHTML = loading("Loading talent pools…");
    $("#pools-sub").textContent = "Organize shortlists and track candidate progress.";
    try {
      const d = await get("/api/pools");
      if (seq !== S.poolsReq) return;
      S.pools = d.items || [];
      if (!S.pools.length){
        box.innerHTML = poolEmpty("folder-open","Create your first talent pool",
          "Group candidates by role or location, then track their progress together.","tp-start","Create pool");
        $("#tp-start").onclick = () => createPool();
        return;
      }
      const entries = S.pools.reduce((n,p) => n + p.member_count, 0);
      $("#pools-sub").textContent = `${S.pools.length} pool${S.pools.length===1?"":"s"} · ${entries.toLocaleString()} pool ${entries===1?"entry":"entries"}`;
      $("#pools-sub").title = "A candidate in two pools counts as two entries.";
      box.innerHTML = `<div class="tp-controls">
        <div class="tp-switch" id="tp-visibility" role="group" aria-label="Pool visibility">
          <button type="button" data-scope="">All pools</button><button type="button" data-scope="private">Private</button>
          <button type="button" data-scope="team">Team</button>
        </div>
        <label class="tp-search"><i class="fas fa-magnifying-glass" aria-hidden="true"></i>
          <input type="search" id="tp-search" autocomplete="off" aria-label="Search pools and jobs" placeholder="Search pools or jobs" value="${esc(poolView.query)}"></label>
        <select id="tp-sort" aria-label="Sort pools"><option value="recent">Recently updated</option><option value="size">Most candidates</option><option value="name">Name A–Z</option></select>
        <span class="sr-only" id="tp-match-count" aria-live="polite"></span>
      </div><div id="tp-grid"></div>`;
      $("#tp-sort").value = poolView.sort;
      $("#tp-sort").onchange = e => { poolView.sort = e.target.value; renderPoolCards(); };
      $("#tp-search").oninput = e => { poolView.query = e.target.value; renderPoolCards(); };
      $("#tp-visibility").onclick = e => {
        const b = e.target.closest("button");
        if (b) { poolView.visibility = b.dataset.scope; renderPoolCards(); }
      };
      $("#tp-grid").onclick = async e => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.dataset.pool) return openPool(b.dataset.pool);
        const pool = S.pools.find(p => p.pool_id === (b.dataset.poolEdit || b.dataset.poolDel));
        if (!pool) return;
        b.closest("details").open = false;
        if (b.dataset.poolEdit) return createPool(pool);
        if (!await confirmDialog({title:"Delete " + pool.name + "?",
          body:"This deletes the pool and all its notes for everyone with access. Candidate profiles stay in the directory.",
          confirm:"Delete pool",danger:true})) return;
        try {
          await del(`/api/pools/${pool.pool_id}`);
          for (const [id,ids] of S.poolMembership) S.poolMembership.set(id,ids.filter(i => i !== pool.pool_id));
          paintPoolButtons();
          if (seq === S.poolsReq) loadPools();
        } catch(err) { toast(err.message || "Could not delete pool.", {kind:"err"}); }
      };
      renderPoolCards();
    } catch(e) {
      if (seq !== S.poolsReq) return;
      box.innerHTML = poolEmpty("circle-exclamation","Couldn’t load talent pools","Check your connection and try again.","tp-retry","Try again");
      $("#tp-retry").onclick = loadPools;
    }
  }

  function poolName(m){
    const full = m.is_released ? [m.first_name,m.last_name].filter(Boolean).join(" ") : "";
    return full || m.masked_name || m.initials || "Name unavailable";
  }
  function poolIdentity(m){
    const name = poolName(m);
    const role = [m.profession_type, providerSubtitle(m)].filter(Boolean).join(" · ");
    return `<span class="tp-person">
      <span class="tp-avatar" aria-hidden="true">${esc(m.initials || "?")}</span>
      <span><strong>${esc(name)}${m.is_released ? "" : ' <i class="fas fa-lock" aria-label="Name masked"></i>'}</strong>
        <small>${esc(role)}</small></span>
    </span>`;
  }
  function poolMemberRow(m){
    const id = esc(m.profile_id), name = esc(poolName(m));
    return `<tr data-row="${id}">
      <td>${poolIdentity(m)}</td>
      <td><span class="tp-location"><i class="fas fa-location-dot" aria-hidden="true"></i>${esc(providerLocation(m) || "Not listed")}</span></td>
      <td><select class="tp-stage" data-stage-for="${id}" data-current="${esc(m.stage)}" aria-label="Stage for ${name}">
        ${ATS_STAGES.map(s => `<option value="${s}"${m.stage === s ? " selected" : ""}>${dashStages[s][0]}</option>`).join("")}
      </select></td>
      <td><button class="tp-note" data-note-for="${id}" aria-label="Edit note for ${name}" title="${esc(m.note || "Add note")}">
        <i class="fas fa-pen" aria-hidden="true"></i><span>${esc(m.note || "Add note")}</span></button></td>
      <td><div class="tp-row-actions">
        <button data-resume="${id}" aria-label="View résumé for ${name}" title="View résumé"><i class="far fa-file-lines"></i></button>
        <button data-message="${id}" aria-label="Message ${name}" title="Message candidate"><i class="far fa-comment-dots"></i></button>
        <button data-submit="${id}" aria-label="Submit ${name} to client" title="Submit to a client"><i class="fas fa-share-from-square"></i></button>
        <button data-pool-remove="${id}" aria-label="Remove ${name} from pool" title="Remove from pool"><i class="fas fa-xmark"></i></button>
      </div></td></tr>`;
  }
  async function openPool(poolId, stage="", query="", page=0){
    const seq = ++S.poolsReq, box = $("#pools-body");
    const current = () => S.activePage === "pools" && seq === S.poolsReq && S.activePool === poolId;
    S.activePool = poolId;
    S.poolStage = stage;
    poolMode(true);
    box.innerHTML = `<button id="pool-back" class="tp-back"><i class="fas fa-arrow-left"></i> All pools</button>
      <div id="tp-detail">${loading("Loading candidates…")}</div>`;
    $("#pool-back").onclick = loadPools;
    const detail = $("#tp-detail");
    try {
      const d = await get(`/api/pools/${poolId}/members`);
      if (!current()) return;
      const p = d.pool, members = d.items || [];
      const listed = S.pools.find(x => x.pool_id === poolId);
      const job = p.job_title || listed?.job_title;
      if (listed) Object.assign(listed,p,{job_title:job});
      const counts = p.stages || {};
      detail.innerHTML = `<div class="tp-heading">
        <div><h1 id="tp-detail-title">${esc(p.name)}</h1>
          <div class="tp-about">${poolVisibility(p)}${job ? `<span><i class="fas fa-briefcase"></i> ${esc(job)}</span>` : ""}</div>
          ${p.description ? `<p>${esc(p.description)}</p>` : ""}</div>
        <div class="tp-actions">
          <button class="tp-btn" id="pool-export" title="Export the entire pool" ${members.length?"":"disabled"}><i class="fas fa-download"></i>Export CSV</button>
          <button class="tp-btn" id="pool-email" ${members.length?"":"disabled"}><i class="far fa-envelope"></i>Email pool</button>
          <button class="tp-btn tp-primary" id="tp-add"><i class="fas fa-plus"></i>Add candidates</button>
        </div></div>
        <div class="tp-board">
          <div class="tp-stages" role="group" aria-label="Filter by recruitment stage">
            <button data-pstage="">All <b>${members.length}</b></button>
            ${ATS_STAGES.map(s => `<button data-pstage="${s}"><i style="background:${dashStages[s][1]}"></i>${dashStages[s][0]} <b>${counts[s] || 0}</b></button>`).join("")}
          </div>
          <div class="tp-tools">
            <label class="tp-search"><i class="fas fa-magnifying-glass"></i><input id="tp-query" type="search" aria-label="Search this pool" placeholder="Search names, roles or locations" value="${esc(query)}"></label>
            <span id="tp-count" aria-live="polite"></span>
            <div id="tp-nav"></div>
          </div>
          <table class="tp-table" aria-label="Pool candidates">
            <thead><tr><th>Candidate</th><th>Location</th><th>Stage</th><th>Note</th><th>Actions</th></tr></thead>
            <tbody id="tp-rows"></tbody>
          </table>
        </div>`;
      const rows = $("#tp-rows"), nav = $("#tp-nav");
      function render(){
        const q = clean(query).toLowerCase();
        const matches = members.filter(m => (!S.poolStage || m.stage === S.poolStage) &&
          (!q || [poolName(m),m.profession_type,providerSubtitle(m),providerLocation(m)].some(v => clean(v).toLowerCase().includes(q))));
        const size = 20, n = matches.length;
        page = Math.max(0,Math.min(page, Math.ceil(n/size)-1));
        $$("#tp-detail [data-pstage]").forEach(b => b.setAttribute("aria-pressed",String(S.poolStage === b.dataset.pstage)));
        $("#tp-count").textContent = (n > size ? `${page*size+1}–${Math.min(n,(page+1)*size)} of ` : "") +
          n.toLocaleString() + (n === 1 ? " candidate" : " candidates");
        nav.hidden = n <= size;
        nav.innerHTML = n <= size ? "" : `<button aria-label="Previous page" ${!page?"disabled":""}><i class="fas fa-chevron-left"></i></button>
          <button aria-label="Next page" ${(page+1)*size>=n?"disabled":""}><i class="fas fa-chevron-right"></i></button>`;
        nav.querySelectorAll("button").forEach((b,i) => b.onclick = () => {page += i ? 1 : -1; render();});
        if (n) rows.innerHTML = matches.slice(page*size,(page+1)*size).map(poolMemberRow).join("");
        else if (!members.length) rows.innerHTML = stateRow(5,poolEmpty("user-plus","No candidates yet","Use Add candidates to start this shortlist."));
        else {
          rows.innerHTML = stateRow(5,poolEmpty("magnifying-glass",q ? "No matching candidates" : "No candidates at this stage",
            "Show the entire pool to see all candidates.","tp-all","Show all candidates"));
          $("#tp-all").onclick = () => { S.poolStage = query = $("#tp-query").value = ""; render(); };
        }
      }
      $("#tp-query").oninput = e => { query = e.target.value; page = 0; render(); };
      $$("#tp-detail [data-pstage]").forEach(b => b.onclick = () => { S.poolStage = b.dataset.pstage; page = 0; render(); });
      $("#pool-export").onclick = () => exportPool(poolId);
      $("#pool-email").onclick = () => emailPool(poolId,S.poolStage);
      $("#tp-add").onclick = () => pickPoolCandidates(p,members,seq);
      // Repaint only after the server accepts the edit. Keep filters, page and scroll position.
      const saving = new Set();
      function refreshMembers(){
        if (!current()) return;
        const totals = {};
        for (const m of members) totals[m.stage] = (totals[m.stage] || 0) + 1;
        if (listed) Object.assign(listed,{member_count:members.length,stages:totals});
        $$("#tp-detail [data-pstage]").forEach(b => {
          b.querySelector("b").textContent = b.dataset.pstage ? totals[b.dataset.pstage] || 0 : members.length;
        });
        $("#pool-export").disabled = $("#pool-email").disabled = !members.length;
        render();
      }
      rows.onchange = async e => {
        const sel = e.target.closest("[data-stage-for]");
        if (!sel) return;
        const member = members.find(m => m.profile_id === sel.dataset.stageFor);
        if (!member || saving.has(member.profile_id)) { sel.value = sel.dataset.current; return; }
        saving.add(member.profile_id);
        sel.disabled = true;
        try {
          const saved = await patch(`/api/pools/${poolId}/members/${sel.dataset.stageFor}`,{stage:sel.value});
          member.stage = saved.stage;
          refreshMembers();
        } catch(err) {
          sel.value = sel.dataset.current;
          sel.disabled = false;
          toast(err.message || "Stage update failed.",{kind:"err"});
        } finally { saving.delete(member.profile_id); }
      };
      rows.onclick = async e => {
        const b = e.target.closest("[data-note-for],[data-pool-remove]");
        if (!b) return;
        const m = members.find(x => x.profile_id === (b.dataset.noteFor || b.dataset.poolRemove));
        if (!m || saving.has(m.profile_id)) return;
        const url = `/api/pools/${poolId}/members/${m.profile_id}`;
        try {
          if (b.dataset.noteFor) {
            const v = await formDialog({title:"Note for " + poolName(m),submit:"Save note",
              intro:p.visibility === "team" ? "Your team can read notes in this pool." : "This note stays with this pool.",
              fields:[{name:"note",label:"Candidate note",type:"textarea",wide:true,value:m.note || ""}]});
            if (!v || !current()) return;
            saving.add(m.profile_id);
            const saved = await patch(url,{note:v.note});
            m.note = saved.note;
          } else {
            if (!await confirmDialog({title:"Remove " + poolName(m) + "?",body:"This removes the candidate and their note from this pool only.",
              confirm:"Remove",danger:true}) || !current()) return;
            saving.add(m.profile_id);
            await del(url);
            members.splice(members.indexOf(m),1);
            S.poolMembership.set(m.profile_id,(S.poolMembership.get(m.profile_id) || []).filter(id => id !== poolId));
            paintPoolButtons();
          }
          refreshMembers();
        } catch(err) { toast(err.message || "Could not update this candidate.",{kind:"err"}); }
        finally { saving.delete(m.profile_id); }
      };
      render();
    } catch(e) {
      if (!current()) return;
      detail.innerHTML = poolEmpty("circle-exclamation","Couldn’t open this pool","Try again or go back to all pools.","tp-retry","Try again");
      $("#tp-retry").onclick = () => openPool(poolId,stage,query,page);
    }
  }

  async function emailPool(poolId,stage=""){
    const v = await formDialog({
      title: "Email this pool",
      intro:"Only candidates with a revealed email address will receive this message. Search text does not limit recipients.",
      submit:"Send email",
      fields:[
        {name:"stage",label:"Recipients",type:"select",wide:true,value:stage,
         options:[["","Entire pool"], ...ATS_STAGES.map(s => [s,dashStages[s][0] + " stage only"])]},
        {name:"subject",label:"Subject",required:true,max:200,wide:true,
         placeholder:"A role that fits your background"},
        {name:"body", label:"Message", type:"textarea", required:true, wide:true,
         placeholder:"Hi — I'm reaching out about an opportunity that matches your experience…"},
      ],
    });
    if (!v) return;
    try {
      const r = await post(`/api/pools/${poolId}/email`, {subject:v.subject, body:v.body, stage:v.stage || null});
      const parts = [`${r.sent} sent`];
      if (r.skipped_not_revealed) parts.push(`${r.skipped_not_revealed} skipped — reveal contact first`);
      if (r.skipped_no_email) parts.push(`${r.skipped_no_email} skipped — no email`);
      toast(parts.join(" · "), {title:"Pool emailed", ms:6500});
    } catch(e){ toast(e.message || "Could not email the pool.", {kind:"err"}); }
  }
  async function exportPool(poolId){
    // Authenticated download: fetch with the bearer token, then save the blob.
    try {
      const res = await fetch(`/api/pools/${poolId}/export.csv`, {headers:{Authorization:"Bearer " + token()}});
      if (!res.ok) throw new Error("Export failed");
      const blob = await res.blob();
      const pool = S.pools.find(p => p.pool_id === poolId);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${(pool ? pool.name : "pool").replace(/[^\w-]+/g,"-")}.csv`;
      document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
    } catch(e) { toast(e.message || "The export did not run.",
                       {title:"Export failed", kind:"err"}); }
  }

  async function createPool(edit=null){
    const seq = S.poolsReq;
    const jobOpts = [["","No linked job order"]];
    try {
      const d = await get(employerDashboardPath());
      (d.jobs || []).filter(j => j.status === "active").forEach(j =>
        jobOpts.push([j.job_id, j.title + (j.city ? ` — ${j.city}${j.state_code ? ", " + j.state_code : ""}` : "")]));
    } catch { /* A pool may be independent of a job. */ }
    if (seq !== S.poolsReq || S.activePage !== "pools") return;
    if (edit?.job_id && !jobOpts.some(([id]) => id === edit.job_id)) jobOpts.push([edit.job_id,edit.job_title || "Current job order"]);
    const v = await formDialog({
      title:edit ? "Edit talent pool" : "New talent pool",
      intro:"Organize candidates for a specific role, location or hiring team.",
      submit:edit ? "Save changes" : "Create pool",
      fields:[
        {name:"name",label:"Pool name",required:true,wide:true,max:120,value:edit?.name,placeholder:"ICU nurses in Austin"},
        {name:"job_id",label:"Job order",hint:"optional",type:"select",options:jobOpts,wide:true,value:edit?.job_id},
        {name:"description",label:"Description",type:"textarea",hint:"optional",wide:true,value:edit?.description,
         placeholder:"What are you looking for?"},
        ...(!edit || edit.owner_user_id === S.user.user_id ? [{name:"visibility",label:"Who can work in this pool?",type:"select",wide:true,value:edit?.visibility,
         options:[["private","Private · Only me"],["team","Team · Everyone at my agency"]]}] : []),
      ],
    });
    if (!v || seq !== S.poolsReq) return;
    try {
      if (edit) await patch(`/api/pools/${edit.pool_id}`,v);
      else await post("/api/pools",{...v,job_id:v.job_id || null});
      toast(edit ? "Changes saved." : "Pool created.", {title:v.name});
      if (seq === S.poolsReq){
        poolView.query = poolView.visibility = "";
        loadPools();
      }
    } catch(e) { toast(e.status === 409 ? "You already have a pool with that name. Pick another."
                            : (e.message || "The pool was not saved."),
            {title:"Could not save pool",kind:"err"}); }
  }

  function pickPoolCandidates(pool,members,seq){
    const existing = new Set(members.map(m => m.profile_id)), picks = new Set();
    const dialog = document.createElement("dialog");
    dialog.className = "tp-picker";
    dialog.setAttribute("aria-labelledby","tp-picker-title");
    dialog.innerHTML = `<header><div><h2 id="tp-picker-title">Add candidates</h2><p>${esc(pool.name)}</p></div>
        <button type="button" aria-label="Close" class="icon-btn" id="tp-close"><i class="fas fa-xmark"></i></button></header>
      <form><label class="tp-search"><i class="fas fa-magnifying-glass"></i>
        <input autofocus required type="search" autocomplete="off" maxlength="120" placeholder="Search candidate profiles" aria-label="Search candidate profiles"></label>
        <button type="submit" class="tp-btn tp-primary">Search</button></form>
      <div id="tp-choices" aria-live="polite"></div>
      <div id="tp-steps"></div>
      <footer><span id="tp-picked" role="status"></span><button class="tp-btn" id="tp-cancel">Cancel</button>
        <button class="tp-btn tp-primary" id="tp-save" disabled>Add to pool</button></footer>`;
    $("#modal-root").replaceChildren(dialog);
    const field = dialog.querySelector("input"), choices = $("#tp-choices"), steps = $("#tp-steps");
    const save = $("#tp-save"), picked = $("#tp-picked");
    let request, busy = false;
    const hint = () => choices.innerHTML = poolEmpty("user-plus","Find candidates","Search by name or specialty. Select one or more profiles to add.");
    const update = () => {
      picked.textContent = picks.size + " selected";
      save.disabled = busy || !picks.size;
    };
    const close = () => { if (!busy) dialog.close(); };
    $("#tp-close").onclick = $("#tp-cancel").onclick = close;
    dialog.oncancel = e => { if (busy) e.preventDefault(); };
    dialog.onclose = () => { request?.abort(); dialog.remove(); };
    field.oninput = () => { request?.abort(); steps.replaceChildren(); hint(); };
    choices.onchange = e => {
      const input = e.target;
      if (input.checked) picks.add(input.value); else picks.delete(input.value);
      update();
    };
    async function search(offset){
      const query = field.value.trim();
      if (!query) return hint();
      request?.abort();
      request = new AbortController();
      const signal = request.signal, limit = 10;
      const params = new URLSearchParams({q:query,providers_only:"true",count:"false",limit,offset});
      choices.innerHTML = loading("Searching profiles…");
      steps.replaceChildren();
      try {
        const d = await getWithSignal("/api/profiles?" + params, signal);
        if (signal.aborted || !dialog.open) return;
        choices.innerHTML = d.items.map(m => {
          const added = existing.has(m.profile_id);
          return `<label class="tp-choice">
            <input type="checkbox" value="${esc(m.profile_id)}" ${added?"disabled":""} ${added || picks.has(m.profile_id)?"checked":""}>
            ${poolIdentity(m)}<span>${added ? "In pool" : esc(providerLocation(m))}</span></label>`;
        }).join("") || poolEmpty("magnifying-glass","No matching profiles","Try another name or specialty.");
        choices.scrollTop = 0;
        if (offset || d.has_next){
          steps.innerHTML = `<button class="tp-btn" ${!offset?"disabled":""}>Previous</button>Page ${1+offset/limit}
            <button class="tp-btn" ${!d.has_next?"disabled":""}>Next</button>`;
          steps.firstElementChild.onclick = () => search(offset-limit);
          steps.lastElementChild.onclick = () => search(offset+limit);
        }
      } catch(err) {
        if (!signal.aborted) choices.innerHTML = poolEmpty("circle-exclamation","Couldn’t search profiles","Try your search again.");
      }
    }
    dialog.querySelector("form").onsubmit = e => { e.preventDefault(); search(0); };
    save.onclick = async () => {
      if (!picks.size || busy || seq !== S.poolsReq) return;
      busy = true;
      choices.inert = field.disabled = true;
      update();
      try {
        const res = await post(`/api/pools/${pool.pool_id}/members`,{profile_ids:[...picks]});
        for (const id of picks) {
          if (res.missing?.includes(id)) continue;
          S.poolMembership.set(id,[...new Set([...(S.poolMembership.get(id)||[]),pool.pool_id])]);
        }
        paintPoolButtons();
        dialog.close();
        toast(`${res.added} added${res.skipped ? ` · ${res.skipped} skipped` : ""}`,{title:pool.name});
        if (seq === S.poolsReq) openPool(pool.pool_id);
      } catch(err) {
        choices.inert = field.disabled = busy = false;
        update();
        picked.textContent = "Couldn’t add candidates. Try again.";
      }
    };
    hint();
    update();
    dialog.showModal();
  }

  // Repaint the Save/Saved pills from local state — no network, so an
  // optimistic save shows instantly and never waits on a round trip.
  function paintPoolButtons(){
    $$("[data-pool-save]").forEach(b => {
      const on = (S.poolMembership.get(b.dataset.poolSave) || []).length > 0;
      b.classList.toggle("saved", on);
      b.innerHTML = `<i class="fas fa-layer-group"></i>${on ? "Saved" : "Save"}`;
    });
  }
  // Which of the visible candidates are already in a pool (drives the Saved pill).
  async function refreshPoolMembership(profileIds){
    if (!isRecruiter() || !profileIds.length) return;
    try {
      const map = await post("/api/pools/membership", {profile_ids: profileIds});
      // Only trust the server for the profiles we asked about, so a pending
      // optimistic save for another row is never clobbered.
      profileIds.forEach(pid => S.poolMembership.set(pid, (map && map[pid]) || []));
      paintPoolButtons();
    } catch(e) { /* non-critical */ }
  }

  function closePoolMenu(){
    const m = $(".pool-menu");
    if (m) m.remove();
  }

  async function openPoolMenu(btn, profileId){
    closePoolMenu();
    if (!S.pools.length){
      try { S.pools = (await get("/api/pools")).items || []; } catch(e) { S.pools = []; }
    }
    const inPools = new Set(S.poolMembership.get(profileId) || []);
    const menu = document.createElement("div");
    menu.className = "pool-menu";
    menu.innerHTML = `<div class="pool-menu-head">Save to pool</div>
      ${S.pools.map(p => `<button data-add="${p.pool_id}" class="${inPools.has(p.pool_id) ? "in-pool" : ""}">
          <i class="fas ${inPools.has(p.pool_id) ? "fa-check" : "fa-plus"}"></i>${esc(p.name)}
        </button>`).join("") || `<div class="pool-menu-head" style="font-weight:400;text-transform:none">No pools yet.</div>`}
      <div class="sep"></div>
      <button data-new-pool="1"><i class="fas fa-folder-plus"></i>New pool…</button>`;
    document.body.appendChild(menu);
    const r = btn.getBoundingClientRect();
    menu.style.top = `${Math.min(r.bottom + 6 + window.scrollY, window.scrollY + innerHeight - menu.offsetHeight - 10)}px`;
    menu.style.left = `${Math.min(r.left + window.scrollX, innerWidth - menu.offsetWidth - 12)}px`;

    menu.querySelectorAll("[data-add]").forEach(b => b.onclick = async () => {
      const poolId = b.dataset.add;
      closePoolMenu();
      const before = S.poolMembership.get(profileId) || [];
      const removing = inPools.has(poolId);
      // Paint first, reconcile after: the pill responds on click, not on latency.
      S.poolMembership.set(profileId, removing
        ? before.filter(x => x !== poolId) : [...before, poolId]);
      paintPoolButtons();
      try {
        if (removing) await del(`/api/pools/${poolId}/members/${profileId}`);
        else await post(`/api/pools/${poolId}/members`, {profile_id: profileId});
      } catch(e) {
        S.poolMembership.set(profileId, before);   // roll back the optimistic paint
        paintPoolButtons();
        toast(e.message || "That did not work.", {title:"Something went wrong", kind:"err"});
      }
    });
    menu.querySelector("[data-new-pool]").onclick = async () => {
      closePoolMenu();
      const v = await formDialog({
        title: "New talent pool",
        submit: "Create and add",
        fields: [
          {name:"name", label:"Pool name", required:true, wide:true},
          {name:"visibility", label:"Who can work it", type:"select",
           options:[["private","Only me"],["team","Everyone at my agency"]]},
        ],
      });
      if (!v) return;
      try {
        const pool = await post("/api/pools", {name:v.name, visibility:v.visibility,
                                               color:"blue"});
        S.pools.unshift(pool);
        S.poolMembership.set(profileId, [...(S.poolMembership.get(profileId) || []), pool.pool_id]);
        paintPoolButtons();
        await post(`/api/pools/${pool.pool_id}/members`, {profile_id: profileId});
        pool.member_count = (pool.member_count || 0) + 1;   // keep the card count honest
      } catch(e) { toast(e.status === 409 ? "You already have a pool with that name. Pick another."
                            : (e.message || "The pool was not saved."),
            {title:"Could not save pool", kind:"err"}); }
    };
  }

  // Everything that runs once a verified user is in: restore their page and
  // prime the badges/searches. Shared by first load and the verify gate.
  // Optional integrations are per-deployment. Read them once, before the
  // Providers table first renders, so a control is never drawn for a feature
  // this server cannot perform.
  async function loadFeatures(){
    try { S.features = await get("/api/features") || {}; }
    catch(e) { S.features = {}; }   // unknown = off; nothing extra is offered
    const medhuntReady = !!S.features.medhunt_backend;
    const repliesNav = $('.nav-item[data-page="medhuntreplies"]');
    if (repliesNav) repliesNav.classList.toggle("hidden", !medhuntReady);
    $$('[data-atab="devices"], [data-atab="replies"]').forEach(
      tab => tab.classList.toggle("hidden", !medhuntReady));
    const monitor = $("#admin-api-monitor");
    if (monitor) monitor.classList.toggle("hidden", !medhuntReady);
  }
  async function enterAppPages(){
    if (isRecruiter()) await loadFeatures();
    const requested = new URLSearchParams(location.search).get("page");
    const saved = localStorage.getItem("hb_page");
    let initial = requested && document.getElementById("page-" + requested)
      ? requested : (saved && document.getElementById("page-" + saved) ? saved : "dashboard");
    if (initial === "medhuntreplies" && !S.features.medhunt_backend) initial = "dashboard";
    S.searches = null;
    $("#pd-saved").open = false;
    $("#saved-chips").innerHTML = "<p>Loading searches…</p>";
    showPage(initial);
    handlePurchaseReturn();
    if (S.activePage !== "dashboard" || !isRecruiter()) refreshUnreadBadge();
    refreshNotificationBadge();
    refreshCredits();
    if (isRecruiter()){
      if (S.providerLastData) renderProviderPage(S.providerLastData);
      // Standing searches are re-counted on entry; anything that grew since
      // the last visit turns into a notification.
      if (S.activePage !== "dashboard") loadSavedSearches().then(checkSavedSearches);
    } else {
      // Professionals' job alerts fire the same way, on load.
      checkSavedSearches();
    }
  }

  async function startApp(){
    // Stash a team-invite token from the URL so it survives the sign-in flow.
    try {
      const it = new URLSearchParams(location.search).get("invite");
      if (it) localStorage.setItem("hb_invite", it);
    } catch(_){}
    // If we were signed out because the account was used elsewhere, say so once.
    try {
      if (localStorage.getItem("hb_signout_reason") === "superseded"){
        localStorage.removeItem("hb_signout_reason");
        setTimeout(() => toast(
          "You were signed out because this account was signed in somewhere else. "
          + "Only one active session is allowed per account.",
          {title:"Signed out", kind:"err", ms:9000}), 400);
      }
    } catch(_){}
    // A splash covers the screen while we validate an existing token, so a
    // logged-in user never sees the login form flash on refresh.
    // If a browser restored the refresh token but lost only the short-lived
    // access token, rebuild the access pair before deciding the user is out.
    if (!token() && localStorage.getItem("hb_refresh")) {
      await refreshTokens();
    }
    if (token()) {
      const ok = await loadMe();
      if (ok && location.hash) history.replaceState(null, "", location.pathname + location.search);
      if (ok === "pending") {
        // Joining the team does not need to wait for email verification. This
        // clears the owner's pending-invitation row as soon as signup succeeds;
        // the invitee still remains behind the verification gate.
        await acceptStashedInvite();
        return;
      }
      if (ok) {
        $("#boot-splash").classList.add("hidden");
        if (await acceptStashedInvite()) await loadMe();
        await enterAppPages();
        return;
      }
    }
    // No token (or it was rejected): show the public home page, not a raw login.
    $("#boot-splash").classList.add("hidden");
    let invited = false;
    try { invited = !!localStorage.getItem("hb_invite"); } catch(_){}
    if (invited){
      showAuth(location.hash === "#login" ? "login" : "signup", "recruiter");
      toast("Create an account or sign in to accept your team invitation.",
            {kind:"info", ms:7000});
    } else {
      showPublicView();
    }
  }
  async function acceptStashedInvite(){
    let tok = null;
    try { tok = localStorage.getItem("hb_invite"); } catch(_){}
    if (!tok) return false;
    try {
      const r = await post("/api/employers/invites/accept", {token: tok});
      S.employer = r.employer || S.employer;
      try { localStorage.setItem("hb_page", "orgadmin"); } catch(_){}
      try { localStorage.removeItem("hb_invite"); } catch(_){}
      try { history.replaceState(null, "", location.pathname); } catch(_){}
      toast(r.already ? `You're already part of ${esc(r.employer.org_name)}.`
                      : `You've joined ${esc(r.employer.org_name)}.`,
            {title:"Team joined", ms:6000});
      return true;
    } catch(e){
      toast(e.message || "This invitation link is no longer valid.",
            {title:"Invitation", kind:"err", ms:6000});
      // Keep the token for a transient failure or an account-email mismatch so
      // the invitee can retry after reconnecting or signing into the right account.
      return false;
    }
  }

  // Public views: the marketing home and the sign-in screen it leads to.
  function showPublicView(){
    if (location.hash === "#signup" || location.hash === "#login"){
      showAuth(location.hash.slice(1), history.state?.role);
    } else showLanding();
  }
  function showLanding(){
    $("#auth-gate").classList.add("hidden");
    $("#auth-form").reset();
    $("#landing").classList.remove("hidden");
    const section = document.getElementById(location.hash.slice(1));
    if (section && $("#landing").contains(section)){
      if (section.tagName === "DETAILS") section.open = true;
      section.scrollIntoView();
    } else $("#landing").scrollTop = 0;
  }
  function showAuth(mode, role){
    if (role) {
      const radio = $$("input[name='signup-role']").find(input => input.value === role);
      if (radio) radio.checked = true;
    }
    $("#landing").classList.add("hidden");
    $("#auth-gate").classList.remove("hidden");
    showAuthMode(mode);
    $("#auth-gate").scrollTop = 0;
    $(mode === "signup" ? "#auth-first" : "#auth-email").focus({preventScroll:true});
  }
  wire();
  startApp();
})();
