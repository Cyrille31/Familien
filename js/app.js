import { parseCSV } from './csv.js';
import { FIELDS, detectMapping, findHeaderRow, headersSignature, buildDatabase, diffDatabases } from './model.js';
import * as store from './storage.js';
import { fetchSheet, fetchSheetWithToken, hashText, parseSheetUrl } from './sheets.js';
import * as auth from './auth.js';
import { fileToCsv } from './importers.js';
import { computeTree, computeCompactTree, computePathTree, renderInto, exportSvgString, PanZoom } from './tree.js';
import { findRelation } from './relation.js';
import { computeOak, exportOakSvg, OAK_STYLE } from './oak.js';
import { computeChrono, CHRONO_STYLE } from './chrono.js';

const APP_VERSION = '1.15.3';
// Fichier de la famille proposé par défaut au premier lancement
const DEFAULT_URL = 'https://docs.google.com/spreadsheets/d/1GVpEFBoonQ2M5ZG7dK4_bNW2w1BkZXE9ZupN6cHlXYM/edit';
// Identifiant client Google (OAuth) pour lire le fichier privé avec son compte Google.
// Il n'est pas secret ; il peut aussi être saisi dans les réglages.
const DEFAULT_CLIENT_ID = '';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  config: { url: DEFAULT_URL, clientId: DEFAULT_CLIENT_ID, autoCheck: true, mapping: null, headersSig: '' },
  data: null,      // { csv, hash, fetchedAt, source, fileName }
  headers: [],
  db: null,
  tree: null,
  rootId: null,
  pending: null,   // nouvelle version du Drive en attente d'accord
  relation: null,  // { a, b } : lien affiché entre deux personnes
  pickFrom: null,  // 1re personne choisie, en attente de la 2e
  ancDepth: 99,
  descDepth: 99,
};

const prefs = {
  get(k, d) { try { const v = localStorage.getItem('familien.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('familien.' + k, JSON.stringify(v)); } catch { /* ignoré */ } },
};

// ---------- Outils d'interface ----------

let toastTimer;
function toast(msg, { action, onAction, duration = 3500 } = {}) {
  const t = $('toast');
  t.innerHTML = `<span>${esc(msg)}</span>`;
  if (action) {
    const b = document.createElement('button');
    b.textContent = action;
    b.onclick = () => { t.hidden = true; onAction(); };
    t.appendChild(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  if (duration) toastTimer = setTimeout(() => { t.hidden = true; }, duration);
}

function busy(btn, on) {
  btn.disabled = on;
  btn.classList.toggle('busy', on);
}

function formatDate(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
}

const years = (p) => {
  const b = p.birthYear, d = p.deathYear;
  if (!b && !d) return p.deceased ? '†' : '';
  return `${b || '?'}${d ? '–' + d : p.deceased ? ' †' : ''}`;
};

// ---------- Données ----------

function prepare(csv, config = state.config) {
  const all = parseCSV(csv);
  const rows = all.slice(findHeaderRow(all));
  if (rows.length < 2) throw new Error('Le fichier est vide ou ne contient que des en-têtes.');
  const headers = rows[0].map((h) => h.trim());
  const sig = headersSignature(headers);
  // Correspondance enregistrée, sauf si la détection automatique reconnaît désormais plus de colonnes
  const auto = detectMapping(headers);
  const saved = config.mapping && config.headersSig === sig ? config.mapping : null;
  const mapping = saved && Object.keys(saved).length >= Object.keys(auto).length ? saved : auto;
  return { rows, headers, sig, mapping, db: buildDatabase(rows, mapping) };
}

async function applyDataset(csv, meta) {
  const prep = prepare(csv);
  state.data = { csv, hash: meta.hash || (await hashText(csv)), fetchedAt: Date.now(), source: meta.source, fileName: meta.fileName || '', sheet: meta.sheet || '' };
  state.config.mapping = prep.mapping;
  state.config.headersSig = prep.sig;
  state.headers = prep.headers;
  state.db = prep.db;
  state.pending = null;
  $('updateDot').hidden = true;
  await store.set('data', state.data);
  await store.set('config', state.config);
  store.requestPersistence();
  if (state.rootId && !state.db.get(state.rootId)) state.rootId = null;
  refreshAll();
  return prep;
}

async function saveConfig() {
  await store.set('config', state.config);
}

function refreshAll() {
  renderSourceInfo();
  renderMapping();
  renderTree(true);
  if (!$('panel').hidden && state.panelId) showPerson(state.panelId);
}

// ---------- Drive ----------

class Redirecting extends Error {}

// Lit le fichier : avec le compte Google si un identifiant client est configuré
// (fichier privé), sinon comme fichier public. `interactive` autorise la
// redirection vers la page de connexion Google.
async function driveFetch(url, interactive) {
  const clientId = state.config.clientId;
  if (!clientId) return fetchSheet(url);
  const token = auth.getToken();
  if (token) {
    try {
      return await fetchSheetWithToken(url, token.token);
    } catch (e) {
      if (e.code !== 'AUTH') throw e;
      auth.clearToken();
    }
  }
  if (!interactive) throw new Redirecting();
  await saveConfig();
  auth.signIn(clientId, 'check');
  throw new Redirecting();
}

async function downloadFromDrive() {
  const url = $('sheetUrl').value.trim();
  if (!url) { toast("Collez d'abord l'adresse du fichier."); $('sheetUrl').focus(); return; }
  const btn = $('btnDownload');
  busy(btn, true);
  try {
    state.config.url = url;
    const csv = await driveFetch(url, true);
    const hash = await hashText(csv);
    if (state.data && state.data.hash === hash) {
      await saveConfig();
      toast('Votre copie est déjà à jour ✓');
      return;
    }
    const prep = await applyDataset(csv, { source: 'drive', hash });
    toast(`${prep.db.persons.size} personnes chargées ✓`);
    $('mappingSection').hidden = false;
  } catch (e) {
    if (!(e instanceof Redirecting)) toast(e.message, { duration: 9000 });
  } finally {
    busy(btn, false);
  }
}

// Montre ce qui a changé et demande l'accord avant de remplacer la copie locale.
function offerUpdate(csv, hash, meta) {
  const prep = prepare(csv);
  const diff = diffDatabases(state.db, prep.db);
  state.pending = { csv, hash, meta };
  if (meta.source === 'drive') $('updateDot').hidden = false;
  const parts = [];
  if (diff.added) parts.push(`<b>${diff.added}</b> personne${diff.added > 1 ? 's' : ''} ajoutée${diff.added > 1 ? 's' : ''}`);
  if (diff.modified) parts.push(`<b>${diff.modified}</b> modifiée${diff.modified > 1 ? 's' : ''}`);
  if (diff.removed) parts.push(`<b>${diff.removed}</b> supprimée${diff.removed > 1 ? 's' : ''}`);
  const fromDrive = meta.source === 'drive';
  $('updateTitle').textContent = fromDrive ? 'Le fichier a changé sur le Drive' : 'Ce fichier est différent de votre copie';
  $('updateText').innerHTML =
    `${parts.length ? parts.join(', ') + '.' : 'Le contenu du fichier a été modifié.'}<br>` +
    `<span class="muted">Votre copie date du ${esc(formatDate(state.data.fetchedAt))}. Voulez-vous la remplacer par ${fromDrive ? 'la version du Drive' : 'ce fichier'} ?</span>`;
  $('dlgUpdate').showModal();
}

async function checkForUpdate({ silent = false } = {}) {
  if (!state.config.url) {
    if (!silent) { openSettings(); toast("Indiquez d'abord l'adresse du fichier sur le Drive."); }
    return;
  }
  if (!navigator.onLine) { if (!silent) toast('Pas de connexion : vous utilisez la copie enregistrée sur l’appareil.'); return; }
  const btn = $('btnCheck');
  busy(btn, true);
  try {
    const csv = await driveFetch(state.config.url, !silent);
    const hash = await hashText(csv);
    state.config.lastCheck = Date.now();
    await saveConfig();
    if (!state.data) {
      await applyDataset(csv, { source: 'drive', hash });
      toast(`${state.db.persons.size} personnes chargées ✓`);
      return;
    }
    if (hash === state.data.hash) {
      if (!silent) toast('Le fichier n’a pas changé : votre copie est à jour ✓');
      return;
    }
    offerUpdate(csv, hash, { source: 'drive' });
  } catch (e) {
    if (!silent && !(e instanceof Redirecting)) toast(e.message, { duration: 9000 });
  } finally {
    busy(btn, false);
  }
}

// ---------- Arbre ----------

const svg = $('treeSvg');
const viewport = $('viewport');
document.head.appendChild(Object.assign(document.createElement('style'), { textContent: OAK_STYLE + CHRONO_STYLE }));

const pz = new PanZoom(svg, viewport, (id) => (state.pickFrom ? showRelation(state.pickFrom, id) : showPerson(id)));

const VIEWS = {
  tree: { label: 'Vue en arbre' },
  mixed: { label: 'Vue intermédiaire : enfants sans descendants en colonne, parents resserrés' },
  compact: { label: 'Vue compacte : descendants en liste, ancêtres en escalier' },
  oak: { label: 'Vue « chêne » : ancêtres dans les racines, descendants dans les branches et les feuilles' },
  chrono: { label: 'Vue chronologique : cercles d’années, les cousins nés la même année sur le même cercle' },
  tree3d: { label: 'Vue 3D : faites tourner l’arbre du doigt, pincez pour zoomer, touchez un écriteau pour ouvrir la fiche' },
};

// Vue 3D : chargée seulement quand on la choisit (bibliothèque Three.js)
const stage3d = $('stage3d');
let view3d = null, build3d = 0;
function close3D() {
  build3d++;
  if (view3d) { view3d.dispose(); view3d = null; }
  stage3d.hidden = true;
}
async function render3D(p, fit) {
  const ticket = ++build3d;
  if (view3d && !fit) return;
  if (view3d) { view3d.dispose(); view3d = null; }
  stage3d.hidden = false;
  svg.style.visibility = 'hidden';
  viewport.textContent = '';
  try {
    const { mount3D } = await import('./tree3d.js');
    if (ticket !== build3d) return;
    const v = await mount3D(stage3d, state.db, {
      rootId: state.rootId, ancDepth: state.ancDepth, descDepth: state.descDepth, step: state.ringStep,
      onPick: (id) => (state.pickFrom ? showRelation(state.pickFrom, id) : showPerson(id)),
    });
    if (ticket !== build3d) { v.dispose(); return; }
    view3d = v;
    state.tree = { three: true, ancCount: v.ancCount, descCount: v.descCount };
    $('treeInfo').textContent = `${p.name} · ${v.ancCount} ascendant${v.ancCount > 1 ? 's' : ''} · ${v.descCount} descendant${v.descCount > 1 ? 's' : ''}`;
  } catch (e) {
    console.error(e);
    toast(`La vue 3D n’a pas pu s’afficher sur cet appareil (${e && e.message ? e.message : e}).`, { duration: 9000 });
  }
}

function renderTree(fit) {
  if (state.relation) return renderRelation(fit);
  $('relBanner').hidden = !state.pickFrom;
  document.body.classList.remove('relation-mode');
  const has = state.db && state.rootId && state.db.get(state.rootId);
  $('empty').hidden = !!has;
  svg.style.visibility = has ? 'visible' : 'hidden';
  $('toolbar').hidden = !has;
  $('treeInfo').hidden = !has;
  if (!has) { close3D(); viewport.textContent = ''; renderEmpty(); return; }
  if (state.view === 'tree3d') {
    const p = state.db.get(state.rootId);
    document.title = `${p.name} – Familien`;
    return render3D(p, fit);
  }
  close3D();
  state.tree = state.view === 'compact' ? computeCompactTree(state.db, state.rootId, state.ancDepth, state.descDepth)
    : state.view === 'oak' ? computeOak(state.db, state.rootId, state.ancDepth, state.descDepth)
    : state.view === 'chrono' ? computeChrono(state.db, state.rootId, state.ancDepth, state.descDepth, state.ringStep)
      : computeTree(state.db, state.rootId, state.ancDepth, state.descDepth, { mixed: state.view === 'mixed' });
  renderInto(viewport, state.db, state.tree);
  const p = state.db.get(state.rootId);
  $('treeInfo').textContent = `${p.name} · ${state.tree.ancCount} ascendant${state.tree.ancCount > 1 ? 's' : ''} · ${state.tree.descCount} descendant${state.tree.descCount > 1 ? 's' : ''}`;
  if (fit) {
    const t = state.tree;
    requestAnimationFrame(() => (t.compact ? pz.focus(t.focusWidth, t.bbox) : pz.fit(t.bbox, !t.oak)));
  }
  document.title = `${p.name} – Familien`;
}

// ---------- Lien entre deux personnes ----------

function startRelationPick(id) {
  state.pickFrom = id;
  hidePanel();
  $('relText').innerHTML = `<b>Lien avec ${esc(state.db.get(id).name)}</b><br><span class="muted">Choisissez la 2e personne : recherchez son nom ou touchez sa case.</span>`;
  $('relBanner').hidden = false;
  search.focus();
}

function showRelation(a, b, push = true) {
  if (a === b) { toast('Choisissez une autre personne.'); return; }
  state.pickFrom = null;
  state.relation = { a, b };
  hidePanel();
  const hash = '#r=' + encodeURIComponent(a) + '|' + encodeURIComponent(b);
  if (push && location.hash !== hash) history.pushState({ a, b }, '', hash);
  renderTree(true);
}

function closeRelation() {
  state.pickFrom = null;
  $('relBanner').hidden = true;
  if (!state.relation) return;
  const back = state.relation.a;
  state.relation = null;
  selectRoot(back);
}

function renderRelation(fit) {
  const { a, b } = state.relation;
  const rel = findRelation(state.db, a, b);
  if (!rel) { state.relation = null; return renderTree(fit); }
  document.body.classList.add('relation-mode');
  close3D();
  $('empty').hidden = true;
  $('toolbar').hidden = false;
  $('treeInfo').hidden = true;
  $('relText').innerHTML = `<b>${esc(rel.text)}</b>${rel.detail ? `<br><span class="muted">${esc(rel.detail)}</span>` : ''}`;
  $('relBanner').hidden = false;
  if (!rel.steps.length) { viewport.textContent = ''; svg.style.visibility = 'hidden'; return; }
  svg.style.visibility = 'visible';
  state.tree = computePathTree(state.db, rel);
  renderInto(viewport, state.db, state.tree);
  document.title = `Lien ${state.db.get(a).name} – ${state.db.get(b).name}`;
  if (fit) requestAnimationFrame(() => pz.fit(state.tree.bbox, false, $('relBanner').offsetHeight + 16));
}

function renderEmpty() {
  document.title = 'Familien';
  if (state.db) {
    $('emptyTitle').textContent = `${state.db.persons.size} personnes dans votre fichier`;
    $('emptyText').innerHTML = 'Tapez le nom d’une personne dans la barre de recherche pour afficher son arbre complet : ascendants et descendants.' +
      (state.data?.fetchedAt ? `<br><span class="muted">Copie locale du ${esc(formatDate(state.data.fetchedAt))}</span>` : '');
    $('btnStart').hidden = true;
  } else {
    $('emptyTitle').textContent = 'Bienvenue dans Familien';
    $('emptyText').textContent = 'Reliez votre fichier généalogique Google Sheets pour commencer.';
    $('btnStart').hidden = false;
  }
}

function selectRoot(id, push = true) {
  if (!state.db?.get(id)) return;
  state.rootId = id;
  prefs.set('root', id);
  if (push && location.hash !== '#p=' + encodeURIComponent(id)) history.pushState({ id }, '', '#p=' + encodeURIComponent(id));
  hidePanel();
  renderTree(true);
}

window.addEventListener('popstate', () => {
  const r = location.hash.match(/^#r=([^|]+)\|(.+)$/);
  if (r && state.db?.get(decodeURIComponent(r[1])) && state.db.get(decodeURIComponent(r[2]))) {
    return showRelation(decodeURIComponent(r[1]), decodeURIComponent(r[2]), false);
  }
  state.relation = null;
  const m = location.hash.match(/^#p=(.+)$/);
  const id = m ? decodeURIComponent(m[1]) : null;
  if (id && state.db?.get(id)) selectRoot(id, false);
  else { state.rootId = null; renderTree(false); }
});

function fillDepthSelect(sel, value) {
  const opts = [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 99];
  sel.innerHTML = opts.map((n) => `<option value="${n}">${n === 99 ? 'Toutes' : n + ' gén.'}</option>`).join('');
  sel.value = String(opts.includes(value) ? value : 99);
}

// ---------- Fiche d'une personne ----------

function personButton(id) {
  const p = state.db.get(id);
  if (!p) return '';
  const sex = p.sex === 'M' ? 'm' : p.sex === 'F' ? 'f' : 'u';
  const y = years(p);
  return `<button class="plink s-${sex}" data-id="${esc(id)}">${esc(p.name)}${y ? ` <small>${esc(y)}</small>` : ''}</button>`;
}

function showPerson(id) {
  const db = state.db;
  const p = db.get(id);
  if (!p) return;
  state.panelOpenedAt = Date.now();
  state.panelId = id;
  const fact = (label, ...vals) => {
    const v = vals.filter(Boolean).join(', ');
    return v ? `<div class="fact"><dt>${esc(label)}</dt><dd>${esc(v)}</dd></div>` : '';
  };
  const group = (label, ids) => ids.length
    ? `<div class="fam"><h4>${esc(label)}</h4><div class="plinks">${ids.map(personButton).join('')}</div></div>` : '';
  const sexLabel = p.sex === 'M' ? 'Homme' : p.sex === 'F' ? 'Femme' : '';
  const parents = [p.father, p.mother].filter(Boolean);
  $('panelBody').innerHTML = `
    <div class="p-head s-${p.sex === 'M' ? 'm' : p.sex === 'F' ? 'f' : 'u'}">
      <h3>${esc(p.name)}</h3>
      <p class="muted">${esc([sexLabel, p.maidenName ? (p.sex === 'F' ? 'née ' : 'né ') + p.maidenName : '', years(p)].filter(Boolean).join(' · '))}</p>
    </div>
    ${id !== state.rootId || state.relation ? `<button class="btn primary block" data-root="${esc(id)}">Afficher son arbre</button>` : ''}
    <button class="btn block" data-rel="${esc(id)}">🔗 Lien avec une autre personne…</button>
    <dl class="facts">
      ${fact('Nom de naissance', p.maidenName)}
      ${fact('Naissance', p.birthDate, p.birthPlace)}
      ${fact('Décès', p.deathDate, p.deathPlace)}
      ${fact('Mariage', p.marriageDate, p.marriagePlace)}
      ${fact('Profession', p.occupation)}
      ${fact('Notes', p.notes)}
      ${p.extras.map(([k, v]) => fact(k, v)).join('')}
    </dl>
    ${group('Parents', parents)}
    ${group(db.spousesOf(id).length > 1 ? 'Conjoints' : 'Conjoint', db.spousesOf(id))}
    ${group('Enfants', db.childrenOf(id))}
    ${group('Frères et sœurs', db.siblingsOf(id))}
  `;
  $('panel').hidden = false;
  $('panelBody').scrollTop = 0;
}

function hidePanel() { $('panel').hidden = true; state.panelId = null; }

$('panelBody').addEventListener('click', (e) => {
  // Ignore un clic qui arrive juste après l'ouverture de la fiche (même toucher)
  if (Date.now() - (state.panelOpenedAt || 0) < 250) return;
  const root = e.target.closest('[data-root]');
  if (root) { state.relation = null; state.pickFrom = null; return selectRoot(root.dataset.root); }
  const rel = e.target.closest('[data-rel]');
  if (rel) return startRelationPick(rel.dataset.rel);
  const link = e.target.closest('.plink');
  if (link) showPerson(link.dataset.id);
});
$('panelClose').onclick = hidePanel;

// ---------- Recherche ----------

const search = $('search');
const results = $('results');
let resultItems = [];

// « fille de Cyrille et Marie Jo Gindre » : distingue les homonymes
function parentsPhrase(p) {
  const f = p.father && state.db.get(p.father), m = p.mother && state.db.get(p.mother);
  if (!f && !m) return '';
  const word = p.sex === 'F' ? 'fille de' : p.sex === 'M' ? 'fils de' : 'enfant de';
  if (f && m) {
    const same = f.lastName && f.lastName === m.lastName && f.firstName && m.firstName;
    return `${word} ${same ? `${f.firstName} et ${m.firstName} ${m.lastName}` : `${f.name} et ${m.name}`}`;
  }
  return `${word} ${(f || m).name}`;
}

function renderResults() {
  const q = search.value;
  if (!state.db || !q.trim()) { results.hidden = true; return; }
  resultItems = state.db.search(q);
  results.innerHTML = resultItems.length
    ? resultItems.map((p, i) => {
      const y = years(p);
      const info = [p.maidenName ? (p.sex === 'F' ? 'née ' : 'né ') + p.maidenName : '', parentsPhrase(p), p.birthPlace].filter(Boolean).join(' · ');
      return `<li role="option" data-i="${i}"><b>${esc(p.name)}</b>${y ? ` <span class="muted">(${esc(y)})</span>` : ''}${info ? `<br><span class="muted small">${esc(info)}</span>` : ''}</li>`;
    }).join('')
    : '<li class="none">Aucune personne trouvée</li>';
  results.hidden = false;
}

function pickResult(i) {
  const p = resultItems[i];
  if (!p) return;
  search.value = '';
  results.hidden = true;
  search.blur();
  if (state.pickFrom) return showRelation(state.pickFrom, p.id);
  state.relation = null;
  selectRoot(p.id);
}

search.addEventListener('input', renderResults);
search.addEventListener('focus', () => {
  renderResults();
  if (!state.db) toast("Reliez d'abord votre fichier (bouton ⚙).");
});
search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); pickResult(0); }
  if (e.key === 'Escape') { search.value = ''; results.hidden = true; }
});
// Le doigt peut faire défiler la liste : la personne n'est choisie qu'au « clic »
// (un toucher sans glisser). pointerdown garde seulement le clavier ouvert.
results.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') e.preventDefault(); });
results.addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]');
  if (li) { e.preventDefault(); pickResult(Number(li.dataset.i)); }
});
search.addEventListener('blur', () => setTimeout(() => { results.hidden = true; }, 150));

// ---------- Réglages ----------

// Lien d'export CSV : ouvert dans le navigateur, il utilise la connexion Google de
// l'utilisateur, donc fonctionne aussi pour un fichier privé partagé avec lui.
function updateCsvLink() {
  const parsed = parseSheetUrl($('sheetUrl').value || state.config.url);
  const link = $('csvLink');
  if (parsed?.urls?.[0]) { link.href = parsed.urls[0]; link.removeAttribute('aria-disabled'); }
  else { link.removeAttribute('href'); link.setAttribute('aria-disabled', 'true'); }
}

function openSettings() {
  $('sheetUrl').value = state.config.url || '';
  updateCsvLink();
  $('autoCheck').checked = !!state.config.autoCheck;
  $('clientId').value = state.config.clientId || '';
  $('redirectUri').textContent = auth.redirectUri();
  renderAuthInfo();
  renderSourceInfo();
  renderMapping();
  $('dlgSettings').showModal();
}

function renderAuthInfo() {
  const box = $('authInfo');
  if (!state.config.clientId) {
    box.innerHTML = '<span class="muted">Non configuré : seuls les fichiers publics peuvent être lus.</span>';
    return;
  }
  const t = auth.getToken();
  box.innerHTML = t
    ? `Connecté à Google jusqu'à ${esc(new Date(t.exp).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))}. <button id="btnSignOut" class="btn ghost">Se déconnecter</button>`
    : '<span class="muted">La connexion sera demandée au prochain téléchargement depuis le Drive.</span>';
  const out = $('btnSignOut');
  if (out) out.onclick = () => { auth.clearToken(); renderAuthInfo(); toast('Déconnecté de Google.'); };
}

function renderSourceInfo() {
  const box = $('sourceInfo');
  if (!state.data || !state.db) { box.hidden = true; return; }
  const src = { drive: 'Google Drive', file: `fichier importé${state.data.fileName ? ' « ' + state.data.fileName + ' »' : ''}${state.data.sheet ? ', onglet « ' + state.data.sheet + ' »' : ''}`, demo: 'exemple' }[state.data.source] || '';
  box.innerHTML = `<b>${state.db.persons.size}</b> personnes enregistrées sur cet appareil<br>
    <span class="muted">Source : ${esc(src)} · copie du ${esc(formatDate(state.data.fetchedAt))}</span>
    ${state.db.offsets.map((o) => `<br><span class="muted">Fiches n° ${o.from} à ${o.to} : numéros de parents et conjoints décalés de ${o.offset} (détecté automatiquement).</span>`).join('')}
    ${state.db.unresolved ? `<br><span class="warn">${state.db.unresolved} lien(s) familial(aux) non retrouvé(s) dans le fichier.</span>` : ''}`;
  box.hidden = false;
}

function renderMapping() {
  const sec = $('mappingSection');
  if (!state.headers.length) { sec.hidden = true; return; }
  sec.hidden = false;
  const m = state.config.mapping || {};
  const options = (sel) => ['<option value="">—</option>',
    ...state.headers.map((h, i) => `<option value="${i}"${String(sel) === String(i) ? ' selected' : ''}>${esc(h || 'Colonne ' + (i + 1))}</option>`)].join('');
  $('mappingGrid').innerHTML = FIELDS.map((f) =>
    `<label><span>${esc(f.label)}</span><select data-key="${f.key}">${options(m[f.key] ?? '')}</select></label>`).join('');
}

$('btnApplyMapping').onclick = async () => {
  const mapping = {};
  for (const sel of $('mappingGrid').querySelectorAll('select')) if (sel.value !== '') mapping[sel.dataset.key] = Number(sel.value);
  state.config.mapping = mapping;
  await saveConfig();
  state.db = prepare(state.data.csv).db;
  refreshAll();
  toast('Correspondance des colonnes appliquée ✓');
};

$('btnSettings').onclick = openSettings;
$('btnStart').onclick = openSettings;
$('btnDownload').onclick = downloadFromDrive;
$('sheetUrl').addEventListener('input', updateCsvLink);
$('sheetUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); downloadFromDrive(); } });
const isClientId = (v) => /^[\w-]+\.apps\.googleusercontent\.com$/.test(v);

$('clientId').onchange = async (e) => {
  const v = e.target.value.trim();
  if (v && !isClientId(v)) {
    toast("Ce n'est pas un identifiant client : il se termine par « .apps.googleusercontent.com » et se crée dans la console Google Cloud (voir le guide). Ce n'est pas votre adresse Gmail.", { duration: 10000 });
    e.target.value = state.config.clientId || '';
    return;
  }
  state.config.clientId = v;
  auth.clearToken();
  await saveConfig();
  renderAuthInfo();
};
$('autoCheck').onchange = async (e) => { state.config.autoCheck = e.target.checked; await saveConfig(); };
$('btnCheck').onclick = () => (state.pending ? $('dlgUpdate').showModal() : checkForUpdate());

$('btnAccept').onclick = async () => {
  $('dlgUpdate').close();
  if (!state.pending) return;
  const { csv, hash, meta } = state.pending;
  try {
    await applyDataset(csv, { ...meta, hash });
    toast(`Mise à jour effectuée : ${state.db.persons.size} personnes ✓`);
  } catch (e) { toast(e.message, { duration: 8000 }); }
};
$('btnRefuse').onclick = () => {
  $('dlgUpdate').close();
  if (state.pending?.meta.source !== 'drive') { state.pending = null; toast('Vous gardez votre version.'); return; }
  toast('Vous gardez votre version. Le point orange rappelle qu’une mise à jour est disponible.', { duration: 5000 });
};

$('fileInput').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const res = await fileToCsv(file, { chooseSheet, preferredSheet: state.data?.sheet });
    if (!res) return; // choix de l'onglet annulé
    const { csv, sheet } = res;
    const meta = { source: 'file', fileName: file.name, sheet };
    if (state.data && state.db) {
      const hash = await hashText(csv);
      if (hash === state.data.hash) { toast('Ce fichier est identique à votre copie ✓'); return; }
      prepare(csv); // vérifie que le fichier est lisible avant de proposer
      $('dlgSettings').close();
      offerUpdate(csv, hash, meta);
      return;
    }
    const prep = await applyDataset(csv, meta);
    $('dlgSettings').close();
    toast(`${prep.db.persons.size} personnes importées ✓ Tapez un nom pour voir son arbre.`, { duration: 6000 });
  } catch (err) { toast(err.message, { duration: 8000 }); }
};

// Classeur Excel avec plusieurs onglets possibles : l'utilisateur choisit
function chooseSheet(list) {
  const dlg = $('dlgSheet');
  $('sheetList').innerHTML = list.map((s, i) => `<label><input type="radio" name="sheet" value="${esc(s.name)}"${i ? '' : ' checked'}>
    <span>${esc(s.name)}</span><small>${s.count} ligne${s.count > 1 ? 's' : ''}</small></label>`).join('');
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      const r = dlg.querySelector('input[name="sheet"]:checked');
      resolve(dlg.returnValue === 'ok' && r ? r.value : null);
    }, { once: true });
  });
}

$('btnDemo').onclick = async () => {
  try {
    const csv = await (await fetch('exemple.csv')).text();
    const prep = await applyDataset(csv, { source: 'demo' });
    $('dlgSettings').close();
    toast(`Exemple chargé : ${prep.db.persons.size} personnes. Cherchez « Louise ».`, { duration: 5000 });
  } catch (err) { toast(err.message); }
};

$('btnClear').onclick = async () => {
  if (!confirm('Effacer le fichier et les réglages enregistrés sur cet appareil ?')) return;
  await store.del('data');
  await store.del('config');
  try { localStorage.clear(); } catch { /* ignoré */ }
  Object.assign(state, { data: null, db: null, headers: [], rootId: null, pending: null,
    config: { url: DEFAULT_URL, clientId: DEFAULT_CLIENT_ID, autoCheck: true, mapping: null, headersSig: '' } });
  $('updateDot').hidden = true;
  hidePanel();
  $('dlgSettings').close();
  history.replaceState(null, '', location.pathname);
  refreshAll();
  toast('Données effacées.');
};

// ---------- Barre d'outils de l'arbre ----------

$('zoomIn').onclick = () => (view3d ? view3d.zoom(1.25) : pz.zoomCenter(1.25));
$('zoomOut').onclick = () => (view3d ? view3d.zoom(0.8) : pz.zoomCenter(0.8));
function setView(view) {
  if (!VIEWS[view]) view = 'tree';
  state.view = view;
  prefs.set('view', view);
  $('viewSelect').value = view;
  $('viewSelect').title = VIEWS[view].label;
  $('ringStepWrap').hidden = view !== 'chrono' && view !== 'tree3d';
}
$('viewSelect').onchange = (e) => {
  setView(e.target.value);
  renderTree(true);
  toast(VIEWS[state.view].label + '.', { duration: 2500 });
};
$('relClose').onclick = closeRelation;
$('ringStep').onchange = (e) => { state.ringStep = Number(e.target.value); prefs.set('ringStep', state.ringStep); renderTree(true); };
$('zoomFit').onclick = () => (view3d ? view3d.fit() : state.tree && pz.fit(state.tree.bbox));
$('ancDepth').onchange = (e) => { state.ancDepth = Number(e.target.value); prefs.set('anc', state.ancDepth); renderTree(true); };
$('descDepth').onchange = (e) => { state.descDepth = Number(e.target.value); prefs.set('desc', state.descDepth); renderTree(true); };

// ---------- Export ----------

function fileBase() {
  const p = state.db.get(state.rootId);
  return 'arbre-' + p.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
}

async function saveBlob(blob, filename) {
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
  if (isMobile && navigator.canShare) {
    const file = new File([blob], filename, { type: blob.type });
    if (navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: filename }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}

// Taille maximale d'une image dessinée par le navigateur (iPhone/iPad : ~16,7 millions de pixels)
function canvasLimits() {
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
  const android = /Android/i.test(navigator.userAgent);
  return { area: ios ? 16.7e6 : android ? 64e6 : 120e6, side: ios ? 8192 : 16384 };
}

// Tailles proposées pour l'export JPG, selon la forme du dessin
function jpgSizes() {
  let aspect, { area, side } = canvasLimits();
  if (view3d) { aspect = view3d.aspect(); side = Math.min(side, view3d.maxSize()); }
  else aspect = state.tree.bbox.w / state.tree.bbox.h;
  const dims = (long) => (aspect >= 1 ? [long, Math.round(long / aspect)] : [Math.round(long * aspect), long]);
  const fits = ([w, h]) => w * h <= area && w <= side && h <= side;
  const out = [1500, 2500, 4000, 6000, 8000, 12000, 16000].map(dims).filter(fits);
  // La plus grande image possible sur cet appareil
  let long = Math.min(side, Math.floor(Math.sqrt(area * Math.max(aspect, 1 / aspect))));
  const max = dims(long);
  if (fits(max) && (!out.length || max[0] * max[1] > out.at(-1)[0] * out.at(-1)[1] * 1.15)) out.push(max);
  return out;
}

function fillJpgSizes() {
  const sizes = jpgSizes();
  const want = Number(prefs.get('jpgLong', 4000));
  const sel = $('jpgSize');
  let best = 0;
  sel.innerHTML = sizes.map(([w, h], i) => {
    if (Math.abs(Math.max(w, h) - want) < Math.abs(Math.max(...sizes[best]) - want)) best = i;
    const cm = (n) => Math.round((n / 300) * 2.54);
    const tag = i === sizes.length - 1 && sizes.length > 1 ? ' (max.)' : '';
    return `<option value="${w}x${h}">${w} × ${h} px · ${cm(w)} × ${cm(h)} cm${tag}</option>`;
  }).join('');
  sel.selectedIndex = best;
  $('jpgQuality').value = String(prefs.get('jpgQ', 0.85));
}

$('btnExport').onclick = () => {
  fillJpgSizes();
  $('expOther').hidden = false;
  $('expSvg').hidden = !!view3d;
  $('dlgExport').showModal();
};

// Dessine l'arbre (SVG) dans une image de w × h pixels
function svgToCanvas(svg, w, h, bg) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const ctx = c.getContext('2d');
        if (!ctx) throw new Error('canvas');
        if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h); }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(c);
      } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error('image'));
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
}
const treeSvg = async () => (state.tree.oak ? exportOakSvg(state.db, state.tree) : exportSvgString(state.db, state.tree));

$('expJpg').onclick = async () => {
  const [w, h] = $('jpgSize').value.split('x').map(Number);
  const q = Number($('jpgQuality').value);
  prefs.set('jpgLong', Math.max(w, h));
  prefs.set('jpgQ', q);
  $('dlgExport').close();
  toast(`Création de l'image ${w} × ${h}…`, { duration: 20000 });
  try {
    let blob;
    if (view3d) blob = await view3d.snapshot({ width: w, height: h, type: 'image/jpeg', quality: q });
    else {
      const c = await svgToCanvas(await treeSvg(), w, h, '#ffffff');
      blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', q));
      c.width = c.height = 1; // libère la mémoire
    }
    if (!blob) throw new Error('vide');
    toast(`Image prête : ${(blob.size / 1e6).toFixed(1)} Mo`);
    await saveBlob(blob, fileBase() + (view3d ? '-3d' : '') + '.jpg');
  } catch {
    toast("Image trop grande pour cet appareil : choisissez une taille plus petite.", { duration: 6000 });
  }
};
$('expSvg').onclick = async () => {
  $('dlgExport').close();
  const s = state.tree.oak ? await exportOakSvg(state.db, state.tree) : exportSvgString(state.db, state.tree);
  await saveBlob(new Blob([s], { type: 'image/svg+xml' }), fileBase() + '.svg');
};
$('expPng').onclick = async () => {
  $('dlgExport').close();
  // Vue 3D : l'image telle qu'on la voit
  if (view3d) { const blob = await view3d.snapshot(); if (blob) await saveBlob(blob, fileBase() + '-3d.png'); return; }
  const { w, h } = state.tree.bbox;
  const s = state.tree.oak ? await exportOakSvg(state.db, state.tree) : exportSvgString(state.db, state.tree);
  // Limite de taille des images sur iPhone (~16 millions de pixels)
  const scale = Math.min(2, Math.sqrt(16e6 / (w * h)), 16000 / w, 16000 / h);
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas');
    c.width = Math.round(w * scale);
    c.height = Math.round(h * scale);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, c.width, c.height);
    c.toBlob((blob) => blob ? saveBlob(blob, fileBase() + '.png') : toast('Arbre trop grand pour une image PNG : utilisez le format SVG.'), 'image/png');
  };
  img.onerror = () => toast("Échec de la création de l'image.");
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s);
};

// ---------- Installation & hors ligne ----------

let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; $('btnInstall').hidden = false; });
$('btnInstall').onclick = async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
  $('btnInstall').hidden = true;
};

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').then((reg) => {
    const notify = (worker) => toast("Une nouvelle version de l'application est disponible.", {
      action: 'Recharger', duration: 0, onAction: () => worker.postMessage('skipWaiting'),
    });
    if (reg.waiting && navigator.serviceWorker.controller) notify(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) notify(w); });
    });
  }).catch(() => { /* hors ligne non disponible */ });
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('panel').hidden) hidePanel();
});

// ---------- Démarrage ----------

async function init() {
  const authResult = auth.handleRedirect();
  $('appVersion').textContent = `Familien ${APP_VERSION}`;
  state.ancDepth = prefs.get('anc', 99);
  state.descDepth = prefs.get('desc', 99);
  state.ringStep = prefs.get('ringStep', 10);
  $('ringStep').value = String(state.ringStep);
  setView(prefs.get('view', 'tree'));
  fillDepthSelect($('ancDepth'), state.ancDepth);
  fillDepthSelect($('descDepth'), state.descDepth);

  const config = await store.get('config');
  if (config) Object.assign(state.config, config);
  if (!isClientId(state.config.clientId || '')) state.config.clientId = DEFAULT_CLIENT_ID;
  const data = await store.get('data');
  if (data?.csv) {
    try {
      const prep = prepare(data.csv);
      state.data = data;
      state.headers = prep.headers;
      state.db = prep.db;
    } catch (e) { toast(e.message); }
  }
  const r = location.hash.match(/^#r=([^|]+)\|(.+)$/);
  if (r && state.db?.get(decodeURIComponent(r[1])) && state.db.get(decodeURIComponent(r[2]))) {
    state.relation = { a: decodeURIComponent(r[1]), b: decodeURIComponent(r[2]) };
    state.rootId = state.relation.a;
  }
  const m = location.hash.match(/^#p=(.+)$/);
  const fromHash = m ? decodeURIComponent(m[1]) : null;
  const start = fromHash && state.db?.get(fromHash) ? fromHash : prefs.get('root', null);
  if (!state.relation && start && state.db?.get(start)) {
    state.rootId = start;
    history.replaceState({ id: start }, '', '#p=' + encodeURIComponent(start));
  }
  renderTree(true);
  if (authResult?.error) {
    toast(authResult.error === 'access_denied' ? 'Connexion Google annulée.' : `Échec de la connexion Google (${authResult.error}).`, { duration: 6000 });
  }
  if (authResult?.action) checkForUpdate();
  else if (!state.db) setTimeout(openSettings, 400);
  else if (state.config.url && state.config.autoCheck && navigator.onLine) checkForUpdate({ silent: true });
}

init();
