import { bindEvents } from '../shared/dom.js';
import { renderPredictions } from './diet-predictions.js';
import { renderAttention } from './diet-coverage.js';
import { exportTimelineCsv } from './diet-export.js';
import { initEliminations, loadEliminations } from './diet-eliminations.js';
import { initConversion, renderConversion } from './diet-convert.js';
import { supabase as sb } from '../shared/supabase.js';
import { TABLES } from '../shared/database-config.js';
import { writeOrQueue, nowStamp, initSync, withTimeout } from '../shared/sync.js';
import { groceryKey, groceryKeysMatch, setStatus } from '../app.js';
import { initAppPage } from '../shared/auth.js';

const CACHE_KEY = 'thecabin_diet_cache';
const LOAD_TIMEOUT_MS = 6000;

// ---------- allergen / trigger tagging ----------
// kind: 'allergen' (top allergens) or 'trigger' (common GI triggers)
const TAGS = {
    // dairy = anything made from milk (milk proteins). lactose = milk sugar, so lactose-free milk is dairy but not lactose.
    dairy:        { kind: 'allergen', words: ['milk','cheese','butter','cream','yogurt','yoghurt','whey','casein','ghee','ice cream','sour cream','half and half','buttermilk','kefir','paneer','custard','cheddar','parmesan','mozzarella','feta','brie','gouda','ricotta','mascarpone'],
                    not: ['dairy[- ]free','non[- ]dairy','\\b(almond|oat|soy|coconut|rice|cashew|hemp|pea|plant)[- ]?(based )?(milk|cream|yogurt|yoghurt|cheese|butter)','\\b(peanut|almond|cashew|nut|cocoa|shea|apple|sunflower) butter','cream of tartar'] },
    lactose:      { kind: 'allergen', words: ['milk','cream','ice cream','sour cream','half and half','yogurt','yoghurt','kefir','ricotta','mascarpone','cottage cheese','cream cheese','condensed milk','custard','buttermilk','whey'],
                    not: ['lactose[- ]free','dairy[- ]free','non[- ]dairy','\\b(almond|oat|soy|coconut|rice|cashew|hemp|pea|plant)[- ]?(based )?(milk|cream|yogurt|yoghurt)','cream of tartar'] },
    gluten:       { kind: 'allergen', words: ['wheat','flour','bread','pasta','barley','rye','couscous','semolina','tortilla','noodle','breadcrumb','soy sauce','cracker','cake','cookie','muffin','pastry','pie','biscuit','scone','brownie','donut','doughnut','pancake','waffle','pizza','bagel','pretzel','bun','croissant','dumpling','cereal','granola','crust','dough','batter','macaroni','mac and cheese','spaghetti','lasagna','ravioli','pita','sandwich','burger','biscotti'] },
    egg:          { kind: 'allergen', words: ['egg','mayo','mayonnaise','meringue'] },
    soy:          { kind: 'allergen', words: ['soy','tofu','tempeh','edamame','miso'] },
    peanut:       { kind: 'allergen', words: ['peanut'] },
    'tree nut':   { kind: 'allergen', words: ['almond','walnut','pecan','cashew','pistachio','hazelnut','macadamia','pine nut'] },
    fish:         { kind: 'allergen', words: ['salmon','tuna','cod','tilapia','anchovy','sardine','fish sauce','trout'] },
    shellfish:    { kind: 'allergen', words: ['shrimp','crab','lobster','prawn','scallop','clam','oyster','mussel'] },
    sesame:       { kind: 'allergen', words: ['sesame','tahini'] },
    'onion/garlic': { kind: 'trigger', words: ['onion','garlic','shallot','leek','scallion'] },
    'high-FODMAP':  { kind: 'trigger', words: ['apple','pear','mango','watermelon','beans','lentil','chickpea','cauliflower','mushroom','honey','agave','asparagus','artichoke','cabbage','broccoli'] },
    spicy:        { kind: 'trigger', words: ['chili','chile','jalapeno','habanero','cayenne','hot sauce','sriracha','red pepper flake','salsa','curry'] },
    caffeine:     { kind: 'trigger', words: ['coffee','espresso','tea','chocolate','cocoa','cola','energy drink'] },
    alcohol:      { kind: 'trigger', words: ['wine','beer','vodka','whiskey','rum','tequila','liquor','bourbon'] },
    'fatty/fried':{ kind: 'trigger', words: ['fried','bacon','sausage','lard','deep-fried','fries'] },
    sweetener:    { kind: 'trigger', words: ['sorbitol','xylitol','mannitol','erythritol','aspartame','sucralose','mio'] },
    carbonated:   { kind: 'trigger', words: ['soda','sparkling','seltzer','carbonated','tonic'] },
    acidic:       { kind: 'trigger', words: ['tomato','citrus','lemon','lime','orange','vinegar'] },
};
const ALL_TAGS = Object.keys(TAGS);
// Whole-word matching (optional plural), so "steak" doesn't hit "tea" and "eggplant" doesn't hit "egg".
const WORD_RES = Object.fromEntries(ALL_TAGS.map(t => [t,
    new RegExp('\\b(?:' + TAGS[t].words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?:e?s)?\\b', 'i')]));
const NOT_RES = Object.fromEntries(ALL_TAGS.filter(t => TAGS[t].not).map(t => [t, new RegExp(TAGS[t].not.join('|'), 'i')]));
const autoTag = name => ALL_TAGS.filter(t => WORD_RES[t].test(name) && !(NOT_RES[t] && NOT_RES[t].test(name)));
// Learned tags: same matching as groceries' aisleIdForItemText (exact -> phrase -> partial),
// reading diet_item_memory (item_key -> tags) instead of aisles.
const gk = t => groceryKey(t);
const rebuildMemoryLookup = () => { state.memoryLookup = new Map(state.memory.map(m => [gk(m.item_key), m.tags])); };
function tagsFor(name) {
    const key = gk(name);
    if (!key) return autoTag(name);
    if (state.memoryLookup.has(key)) return state.memoryLookup.get(key);       // exact: your saved tags only
    const longest = (a, b) => gk(b.item_key).length - gk(a.item_key).length;
    const hit =
        state.memory.filter(m => { const k = gk(m.item_key); return k && (key.includes(k) || k.includes(key)); }).sort(longest)[0] ||
        state.memory.filter(m => groceryKeysMatch(name, m.item_key)).sort(longest)[0];
    // Fuzzy hit: union with keyword guess so "garlic chicken" keeps garlic even if only "chicken" was saved.
    return hit ? [...new Set([...hit.tags, ...autoTag(name)])] : autoTag(name);
}
async function rememberTags(name, tags) {
    const key = gk(name); if (!key) return;
    const row = { item_key: key, tags, updated_at: nowStamp() };
    const i = state.memory.findIndex(m => m.item_key === key);
    i >= 0 ? (state.memory[i] = row) : state.memory.push(row);
    rebuildMemoryLookup();
    saveToLocalCache();
    writeOrQueue(sb, {
        table: TABLES.DIET_ITEM_MEMORY,
        type: 'upsert',
        id: key,
        idColumn: 'item_key',
        payload: row,
        options: { onConflict: 'item_key' }
    });
}
// Suspected triggers get the site's priority chip style; everything else is a plain chip.
const PRIORITY_TAGS = new Set(['gluten', 'dairy', 'lactose', 'high-FODMAP', 'sweetener', 'fatty/fried']);
const chipClass = t => 'chip' + (PRIORITY_TAGS.has(t) ? ' priority-chip' : '');

// ---------- helpers ----------
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
const nowLocal = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const fmt = iso => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const state = { memory: [], memoryLookup: new Map(), ingredients: [], meals: [], symptoms: [], recipes: [], supplements: [], skippedDays: [], picked: new Set() };

function saveToLocalCache() {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({
            memory: state.memory,
            ingredients: state.ingredients,
            meals: state.meals,
            symptoms: state.symptoms,
            recipes: state.recipes,
            supplements: state.supplements,
            skippedDays: state.skippedDays,
            timestamp: Date.now()
        }));
    } catch (e) {}
}

function loadFromLocalCache() {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return false;
        const data = JSON.parse(raw);
        if (!data || !Array.isArray(data.ingredients)) return false;
        state.memory = data.memory || [];
        rebuildMemoryLookup();
        state.ingredients = data.ingredients || [];
        state.meals = data.meals || [];
        state.symptoms = data.symptoms || [];
        state.recipes = data.recipes || [];
        state.supplements = data.supplements || [];
        state.skippedDays = data.skippedDays || [];
        return true;
    } catch (e) {
        return false;
    }
}

// ---------- load ----------
async function loadAll() {
    const hadCached = loadFromLocalCache();
    if (hadCached) {
        renderAll();
    }

    try {
        const [ing, meals, sym, rec, mem, sup, skip] = await withTimeout(Promise.all([
            sb.from(TABLES.DIET_INGREDIENTS).select('*').order('name'),
            sb.from(TABLES.DIET_MEALS).select('*, diet_meal_ingredients(ingredient_id)').order('eaten_at', { ascending: false }).limit(200),
            sb.from(TABLES.DIET_SYMPTOMS).select('*').order('occurred_at', { ascending: false }).limit(200),
            sb.from(TABLES.RECIPES).select('*').order('name'),   // read-only; GI tables never write here
            sb.from(TABLES.DIET_ITEM_MEMORY).select('*'),
            sb.from(TABLES.DIET_SUPPLEMENTS).select('*').order('taken_at', { ascending: false }).limit(200),
            sb.from(TABLES.DIET_SKIPPED_DAYS).select('*').order('day', { ascending: false }).limit(100),
        ]), LOAD_TIMEOUT_MS, 'Loading diet data');

        state.memory = mem.data || [];
        rebuildMemoryLookup();
        state.ingredients = ing.data || [];
        state.meals = meals.data || [];
        state.symptoms = sym.data || [];
        state.recipes = rec.data || [];
        state.supplements = sup.data || [];
        state.skippedDays = skip?.data || [];
        renderAll();
        saveToLocalCache();
        await loadEliminations();
    } catch (err) {
        console.error('Failed to load diet data:', err);
        if (!hadCached) {
            await loadEliminations();
        }
    }
}

// ---------- ingredients ----------
async function addIngredient(name, extra = {}) {
    try {
        name = name.trim();
        if (!name) return null;
        const existing = state.ingredients.find(i => i.name.toLowerCase() === name.toLowerCase());
        if (existing) return existing;
        const id = crypto.randomUUID();
        const data = { id, name, tags: tagsFor(name), ...extra, created_at: nowStamp() };
        state.ingredients.push(data);
        state.ingredients.sort((a, b) => a.name.localeCompare(b.name));
        renderAll();
        saveToLocalCache();
        writeOrQueue(sb, {
            table: TABLES.DIET_INGREDIENTS,
            type: 'insert',
            id,
            payload: data
        });
        return data;
    } catch (err) {
        console.error('Failed to add ingredient:', err);
        return null;
    }
}

async function updateIngredient(id, patch) {
    try {
        const ing = state.ingredients.find(i => i.id === id);
        if (ing) {
            Object.assign(ing, patch);
            if (patch.tags) await rememberTags(ing.name, patch.tags);   // tag edits are remembered by exact name
            renderAll();
            saveToLocalCache();
        }
        writeOrQueue(sb, {
            table: TABLES.DIET_INGREDIENTS,
            type: 'update',
            id,
            payload: { ...patch, updated_at: nowStamp() }
        });
    } catch (err) {
        console.error('Failed to update ingredient:', err);
    }
}

// Recipe ingredient formats vary; handles array, JSON-ish array, or newline/comma text.
function parseRecipeIngredients(r) {
    const raw = r.ingredients ?? r.ingredient_list ?? '';
    const list = Array.isArray(raw) ? raw : String(raw).split(/[\n,]/);
    return list
        .map(s => (typeof s === 'string' ? s : s?.name || ''))
        .map(s => s.replace(/^[\s\-•*\d./]+/, '')                                   // leading qty/bullet
            .replace(/^(cups?|tbsp|tsp|oz|lb|lbs|g|kg|ml|cloves?|cans?)\b\s*(of\s+)?/i, '')
            .replace(/\(.*?\)/g, '').trim())
        .filter(Boolean);
}

async function importRecipe(recipeId) {
    try {
        const r = state.recipes.find(x => String(x.id) === String(recipeId));
        if (!r) return;
        for (const name of parseRecipeIngredients(r)) await addIngredient(name, { source_recipe_id: r.id });
        renderAll();
    } catch (err) {
        console.error('Failed to import recipe:', err);
    }
}

function renderIngredients() {
    const uses = usageCounts();
    $('recipeSelect').innerHTML = '<option value="">Import from recipe…</option>' +
        state.recipes.map(r => `<option value="${esc(r.id)}">${esc(r.name || r.title)}</option>`).join('');
    $('ingList').innerHTML = state.ingredients.map(i => `
    <div class="diet-row" data-id="${i.id}">
      <span class="star${i.is_frequent ? ' on' : ''}" data-star title="${i.is_frequent ? 'Starred: always shown when logging a meal. Tap to unstar.' : 'Tap to star: always show when logging a meal'}">${i.is_frequent ? '★' : '☆'}</span>
      <strong>${esc(i.name)}</strong> ${(uses.get(i.id) || 0) ? `<a href="#meals" class="use-link" data-filter-ingredient="${i.id}" title="Show these meals">${uses.get(i.id)}&times; logged</a>` : '<small>0&times; logged</small>'}
      <div>${ALL_TAGS.map(t => `<span class="${chipClass(t)} ${i.tags.includes(t) ? '' : 'off'}" data-tag="${esc(t)}">${esc(t)}</span>`).join('')}</div>
      <button type="button" class="icon-delete del" title="Delete ingredient">✕</button>
    </div>`).join('') || '<p>No ingredients yet.</p>';
}

// ---------- meals ----------
// How many logged meals each ingredient appears in.
function usageCounts() {
    const counts = new Map();
    state.meals.forEach(m => (m.diet_meal_ingredients || []).forEach(x => counts.set(x.ingredient_id, (counts.get(x.ingredient_id) || 0) + 1)));
    return counts;
}
const TOP_USED = 6;       // most-used ingredients shown as chips automatically, besides starred ones
const MIN_USES = 2;       // ...once they have appeared in at least this many meals
function renderMealPicker() {
    const uses = usageCounts();
    const starred = state.ingredients.filter(i => i.is_frequent);
    const common = state.ingredients.filter(i => !i.is_frequent && (uses.get(i.id) || 0) >= MIN_USES)
        .sort((a, b) => uses.get(b.id) - uses.get(a.id)).slice(0, TOP_USED);
    const shown = new Set([...starred, ...common].map(i => i.id));
    const picked = state.ingredients.filter(i => state.picked.has(i.id) && !shown.has(i.id));
    $('mealPicker').innerHTML =
        `<div><small>Starred, most used, and selected (tap to toggle):</small><br>` +
        [...starred, ...common, ...picked].map(i => `<span class="chip ${state.picked.has(i.id) ? '' : 'off'}" data-id="${i.id}">${esc(i.name)}</span>`).join('') +
        `</div><input id="mealAdd" class="text-input" list="ingOptions" placeholder="Add any ingredient (new ones are created)" style="width:100%">
     <datalist id="ingOptions">${state.ingredients.map(i => `<option value="${esc(i.name)}">`).join('')}</datalist>
     <select id="mealRecipe" class="text-input"><option value="">Add all from recipe…</option>${state.recipes.map(r => `<option value="${esc(r.id)}">${esc(r.name || r.title)}</option>`).join('')}</select>`;
}
// ---------- edit state: click a meal or symptom row to load it into its form ----------
let editMealId = null, editSymId = null;
let mealFilterId = null;      // ingredient id the Meals list is filtered to, or null for all meals
const toLocalInput = v => { const d = new Date(v); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

function applySkippedUI() { $('mealPicker').hidden = $('mealSkipped').checked; }
function setMealMode() {
    const editing = !!editMealId;
    $('mealFormTitle').textContent = editing ? 'Edit Meal' : 'Log a Meal';
    $('mealSubmit').textContent = editing ? 'Update meal' : 'Add meal';
    $('mealCancel').hidden = !editing;
    applySkippedUI();
}
function resetMealForm() {
    editMealId = null; state.picked.clear();
    $('mealWhen').value = nowLocal(); $('mealLabel').value = ''; $('mealNotes').value = ''; $('mealSkipped').checked = false; $('mealSize').value = '';
    setMealMode();
}
function startEditMeal(id) {
    const m = state.meals.find(x => x.id === id); if (!m) return;
    editMealId = id;                                           // overwrites whatever was in the form
    $('mealWhen').value = toLocalInput(m.eaten_at); $('mealLabel').value = m.label || ''; $('mealNotes').value = m.notes || '';
    $('mealSkipped').checked = !!m.skipped; $('mealSize').value = m.meal_size || '';
    state.picked = new Set(m.diet_meal_ingredients.map(x => x.ingredient_id));
    setMealMode(); renderAll();
    location.hash = 'meals';
    $('mealForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// Symptom form: "Symptom" entries are problems; "Positive" entries mean digestion felt good.
// Bristol type decides whether an entry is a symptom or a positive: 1-2 and 6-7 are negative, 3-5 positive.
const NEGATIVE_BRISTOL = [1, 2, 6, 7];
const BM_RE = /\bbm\b|bowel movement/i;        // a plain BM entry defaults to Bristol 5
function applyBristolPolarity() {
    const b = +$('symBristol').value;
    if (!b) return;
    $('symType').value = NEGATIVE_BRISTOL.includes(b) ? 'negative' : 'positive';
    setSymType();
}
const BRISTOL_RE = /diarrh|loose|stool|bowel|constip|\bbm\b|poop|toilet/i;
function setBristolVisibility() {
    const show = BRISTOL_RE.test($('symName').value) || !!$('symBristol').value;
    $('symBristol').hidden = !show;
    $('bristolHelp').hidden = !show;
    $('symUrgency').hidden = !show;                                   // urgency: bowel movements only (positive or negative)
    $('symPain').hidden = $('symType').value === 'positive';          // pain: negative symptoms only
}
function setSymType() {
    const positive = $('symType').value === 'positive';
    $('symName').setAttribute('list', positive ? 'symOptionsPositive' : 'symOptions');
    $('symName').placeholder = positive ? 'Positive (e.g. Felt fine)' : 'Symptom';
    setBristolVisibility();
}
function setSymMode() {
    const editing = !!editSymId;
    $('symFormTitle').textContent = editing ? 'Edit Entry' : 'Log a Symptom';
    $('symSubmit').textContent = editing ? 'Update entry' : 'Add entry';
    $('symCancel').hidden = !editing;
    setSymType();
}
function resetSymForm() {
    editSymId = null;
    $('symType').value = 'negative';
    $('symWhen').value = nowLocal(); $('symName').value = ''; $('symPain').value = ''; $('symUrgency').value = ''; $('symNotes').value = ''; $('symBristol').value = '';
    setSymMode();
}
function startEditSym(id) {
    const s = state.symptoms.find(x => x.id === id); if (!s) return;
    editSymId = id;
    $('symType').value = s.positive ? 'positive' : 'negative';
    $('symWhen').value = toLocalInput(s.occurred_at); $('symName').value = s.symptom || '';
    $('symPain').value = s.pain ?? ''; $('symUrgency').value = s.urgency ?? ''; $('symNotes').value = s.notes || ''; $('symBristol').value = s.bristol ?? '';
    setSymMode(); renderAll();
    location.hash = 'symptoms';
    $('symForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

const mealTags = m => {
    const ids = (m.diet_meal_ingredients || []).map(x => x.ingredient_id);
    const ings = ids.map(id => state.ingredients.find(i => i.id === id)).filter(Boolean);
    return { ings, tags: [...new Set(ings.flatMap(i => i.tags))] };
};
const mealHtml = m => {
    const { ings, tags } = mealTags(m);
    const body = m.skipped ? '' : `<div>${ings.map(i => esc(i.name)).join(', ')}</div>
    <div>${tags.map(t => `<span class="${chipClass(t)}">${esc(t)}</span>`).join('')}</div>`;
    return `<div class="diet-row${editMealId === m.id ? ' editing' : ''}" data-meal-id="${m.id}">
    <div class="diet-row-top"><span><strong>${esc(m.label || 'Meal')}</strong> ${m.skipped ? '<span class="chip">Not eaten</span> ' : ''}${m.meal_size ? `<span class="chip">${esc(m.meal_size[0].toUpperCase() + m.meal_size.slice(1))}</span> ` : ''}<small>${fmt(m.eaten_at)}</small></span>
      <button type="button" class="icon-delete" title="Delete meal" data-del-meal="${m.id}">✕</button></div>
    ${body}
    ${m.notes ? `<small>${esc(m.notes)}</small>` : ''}</div>`;
};

const symHtml = (s, hint = '') => `<div class="diet-row${editSymId === s.id ? ' editing' : ''}" data-sym-id="${s.id}">
  <div class="diet-row-top"><span><strong>${esc(s.symptom)}</strong> ${s.positive ? '<span class="chip">Positive</span> ' : ''}${s.bristol ? `<span class="chip">Bristol ${s.bristol}</span> ` : ''}
    ${s.pain ? `<span class="sev">Pain ${s.pain}/10</span> ` : ''}${s.urgency ? `<span class="sev">Urgency ${s.urgency}/10</span> ` : ''}${s.severity && !s.pain && !s.urgency ? `<small>(old severity ${s.severity}/10)</small> ` : ''}<small>${fmt(s.occurred_at)}</small></span>
    <button type="button" class="icon-delete" title="Delete entry" data-del-sym="${s.id}">✕</button></div>
  ${s.notes ? `<div><small>${esc(s.notes)}</small></div>` : ''}${hint}</div>`;

// ---------- supplements (pills) ----------
let editSuppId = null;
function setSuppMode() {
    const editing = !!editSuppId;
    $('suppFormTitle').textContent = editing ? 'Edit Supplement' : 'Log a Supplement';
    $('suppSubmit').textContent = editing ? 'Update supplement' : 'Add supplement';
    $('suppCancel').hidden = !editing;
}
function resetSuppForm() {
    editSuppId = null;
    $('suppWhen').value = nowLocal(); $('suppName').value = ''; $('suppDose').value = ''; $('suppNotes').value = '';
    setSuppMode();
}
function startEditSupp(id) {
    const s = state.supplements.find(x => x.id === id); if (!s) return;
    editSuppId = id;
    $('suppWhen').value = toLocalInput(s.taken_at); $('suppName').value = s.name || '';
    $('suppDose').value = s.dose || ''; $('suppNotes').value = s.notes || '';
    setSuppMode(); renderAll();
    location.hash = 'supplements';
    $('suppForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}
const suppHtml = (s, showTag = false) => `<div class="diet-row${editSuppId === s.id ? ' editing' : ''}" data-supp-id="${s.id}">
  <div class="diet-row-top"><span><strong>${esc(s.name)}</strong> ${showTag ? '<span class="chip">Supplement</span> ' : ''}${s.dose ? `<span class="chip">${esc(s.dose)}</span> ` : ''}<small>${fmt(s.taken_at)}</small></span>
    <button type="button" class="icon-delete" title="Delete supplement entry" data-del-supp="${s.id}">✕</button></div>
  ${s.notes ? `<div><small>${esc(s.notes)}</small></div>` : ''}</div>`;
function renderSupplements() {
    // One-tap chips for the supplements you log most, with the dose from the latest entry (list is newest first).
    const seen = new Map();
    state.supplements.forEach(s => {
        const key = (s.name || '').trim().toLowerCase(); if (!key) return;
        const c = seen.get(key) || { name: s.name, dose: s.dose || '', n: 0 };
        c.n++; seen.set(key, c);
    });
    const names = [...seen.values()];
    $('suppQuick').innerHTML = names.sort((a, b) => b.n - a.n).slice(0, 8)
        .map(c => `<span class="chip" data-supp-quick="${esc(c.name)}" data-dose="${esc(c.dose)}">${esc(c.name)}</span>`).join('');
    $('suppOptions').innerHTML = names.map(c => `<option value="${esc(c.name)}">`).join('');
    $('suppList').innerHTML = state.supplements.map(s => suppHtml(s)).join('') || '<p>No supplements logged yet.</p>';
}

const dayLabel = t => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
const skipHtml = s => `<div class="diet-row" data-skip-id="${s.id}">
  <div class="diet-row-top"><span><strong>Day skipped</strong> <span class="chip">Skipped</span> <small>${dayLabel(new Date(`${s.day}T12:00:00`))}</small></span>
    <button type="button" class="icon-delete" title="Delete skipped day entry" data-del-skip="${s.id}">✕</button></div>
  ${s.notes ? `<div><small>${esc(s.notes)}</small></div>` : ''}</div>`;

// ---------- timeline: meals + symptoms interleaved, with "meals in prior 6h" per symptom ----------
function renderTimeline() {
    const WINDOW = 6 * 3600e3;
    const items = [
        ...state.meals.map(m => ({ t: new Date(m.eaten_at), html: mealHtml(m) })),
        ...state.supplements.map(s => ({ t: new Date(s.taken_at), html: suppHtml(s, true) })),
        ...state.skippedDays.map(s => ({ t: new Date(`${s.day}T12:00:00`), html: skipHtml(s) })),
        ...state.symptoms.map(s => {
            const t = new Date(s.occurred_at);
            let hint = '';
            if (!s.positive) {
                const prior = state.meals.filter(m => { const d = t - new Date(m.eaten_at); return d >= 0 && d <= WINDOW; });
                const tags = [...new Set(prior.flatMap(m => mealTags(m).tags))];
                hint = tags.length ? `<div><small>Eaten in prior 6h:</small> ${tags.map(x => `<span class="${chipClass(x)}">${esc(x)}</span>`).join('')}</div>` : '';
            }
            return { t, html: symHtml(s, hint) };
        }),
    ].sort((a, b) => b.t - a.t);
    $('timelineList').innerHTML = items.map(i => i.html).join('') || '<p>Nothing logged yet.</p>';
}

// ---------- tabs (hash-routed, same pattern as creditcards.js) ----------
const TAB_KEYS = ['timeline', 'meals', 'symptoms', 'supplements', 'ingredients', 'eliminations', 'predictions'];
const tabFromHash = () => (TAB_KEYS.includes(location.hash.slice(1)) ? location.hash.slice(1) : TAB_KEYS[0]);

function switchTab(tabKey) {
    document.querySelectorAll('#elimination-tabs .tab').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tabKey));
    TAB_KEYS.forEach(key => {
        const pane = document.getElementById(`tab-${key}`);
        if (pane) pane.hidden = key !== tabKey;
    });
}

// ---------- declarative event map ----------
bindEvents(document, {
    'click #ingList [data-tag]': async (e, tagEl) => {
        const row = tagEl.closest('.diet-row'); if (!row) return;
        const ing = state.ingredients.find(i => i.id === row.dataset.id);
        if (!ing) return;
        const t = tagEl.dataset.tag;
        await updateIngredient(ing.id, { tags: ing.tags.includes(t) ? ing.tags.filter(x => x !== t) : [...ing.tags, t] });
    },
    'click #ingList .del': async (e, delBtn) => {
        const row = delBtn.closest('.diet-row'); if (!row) return;
        const ing = state.ingredients.find(i => i.id === row.dataset.id);
        if (!ing) return;
        if (!confirm(`Delete ${ing.name}? It will be removed from logged meals too.`)) return;
        state.ingredients = state.ingredients.filter(i => i.id !== ing.id);
        state.meals.forEach(m => {
            if (m.diet_meal_ingredients) {
                m.diet_meal_ingredients = m.diet_meal_ingredients.filter(x => x.ingredient_id !== ing.id);
            }
        });
        renderAll();
        saveToLocalCache();
        writeOrQueue(sb, {
            table: TABLES.DIET_INGREDIENTS,
            type: 'delete',
            id: ing.id
        });
    },
    'click #ingList [data-star]': async (e, star) => {
        const row = star.closest('.diet-row'); if (!row) return;
        const ing = state.ingredients.find(i => i.id === row.dataset.id);
        if (ing) await updateIngredient(ing.id, { is_frequent: !ing.is_frequent });
    },
    'submit #ingForm': async (e) => {
        e.preventDefault();
        await addIngredient($('ingName').value, { is_frequent: false });
        $('ingName').value = '';
        renderAll();
    },
    'submit #recipeImportForm': async (e) => {
        e.preventDefault();
        await importRecipe($('recipeSelect').value);
    },
    'click #mealPicker [data-id]': (e, chip) => {
        const id = chip.dataset.id; if (!id) return;
        state.picked.has(id) ? state.picked.delete(id) : state.picked.add(id);
        renderMealPicker();
    },
    'change #mealAdd': async (e, input) => {
        if (input.value.trim()) {
            const ing = await addIngredient(input.value);
            if (ing) state.picked.add(ing.id);
            renderAll();
        }
    },
    'change #mealRecipe': async (e, select) => {
        if (select.value) {
            const r = state.recipes.find(x => String(x.id) === select.value);
            if (r) {
                for (const n of parseRecipeIngredients(r)) {
                    const ing = await addIngredient(n, { source_recipe_id: r.id });
                    if (ing) state.picked.add(ing.id);
                }
                if (!$('mealLabel').value) $('mealLabel').value = r.name || r.title || '';
                renderAll();
            }
        }
    },
    'change #mealSkipped': () => applySkippedUI(),
    'change #symType': () => setSymType(),
    'input #symName': () => {
        if (BM_RE.test($('symName').value) && !$('symBristol').value) { $('symBristol').value = '5'; applyBristolPolarity(); }
        setBristolVisibility();
    },
    'change #symBristol': () => applyBristolPolarity(),
    'click #mealCancel': () => { resetMealForm(); renderAll(); },
    'click #symCancel': () => { resetSymForm(); renderAll(); },
    'click [data-del-meal], [data-del-sym], [data-del-supp], [data-del-skip]': async (e, del) => {
        const kind = del.dataset.delMeal ? 'meal' : del.dataset.delSym ? 'sym' : del.dataset.delSupp ? 'supp' : 'skip';
        const id = del.dataset.delMeal || del.dataset.delSym || del.dataset.delSupp || del.dataset.delSkip;
        const table = { meal: TABLES.DIET_MEALS, sym: TABLES.DIET_SYMPTOMS, supp: TABLES.DIET_SUPPLEMENTS, skip: TABLES.DIET_SKIPPED_DAYS }[kind];
        if (!confirm({ meal: 'Delete this meal?', sym: 'Delete this entry?', supp: 'Delete this supplement entry?', skip: 'Delete this skipped day record?' }[kind])) return;
        if (kind === 'meal') state.meals = state.meals.filter(m => m.id !== id);
        if (kind === 'sym') state.symptoms = state.symptoms.filter(s => s.id !== id);
        if (kind === 'supp') state.supplements = state.supplements.filter(s => s.id !== id);
        if (kind === 'skip') state.skippedDays = state.skippedDays.filter(s => s.id !== id);
        if (kind === 'meal' && editMealId === id) resetMealForm();
        if (kind === 'sym' && editSymId === id) resetSymForm();
        if (kind === 'supp' && editSuppId === id) resetSuppForm();
        renderAll();
        saveToLocalCache();
        writeOrQueue(sb, {
            table,
            type: 'delete',
            id
        });
    },
    'click .diet-row[data-meal-id], .diet-row[data-sym-id], .diet-row[data-supp-id]': (e, row) => {
        if (e.target.closest('button, a, input, select, label, textarea')) return;
        if (row.dataset.mealId) startEditMeal(row.dataset.mealId);
        else if (row.dataset.symId) startEditSym(row.dataset.symId);
        else startEditSupp(row.dataset.suppId);
    },

    // ---- Supplements ----
    'click #suppQuick [data-supp-quick]': (e, chip) => {
        $('suppName').value = chip.dataset.suppQuick; $('suppDose').value = chip.dataset.dose || '';
    },
    'click #suppCancel': () => { resetSuppForm(); renderAll(); },
    'submit #suppForm': async (e) => {
        e.preventDefault();
        try {
            const fields = { taken_at: new Date($('suppWhen').value).toISOString(), name: $('suppName').value.trim(),
                dose: $('suppDose').value.trim() || null, notes: $('suppNotes').value || null };
            if (!fields.name) return;
            if (editSuppId) {
                const row = state.supplements.find(s => s.id === editSuppId);
                if (row) Object.assign(row, fields);
                writeOrQueue(sb, {
                    table: TABLES.DIET_SUPPLEMENTS,
                    type: 'update',
                    id: editSuppId,
                    payload: { ...fields, updated_at: nowStamp() }
                });
            } else {
                const id = crypto.randomUUID();
                const row = { id, ...fields, created_at: nowStamp() };
                state.supplements.unshift(row);
                writeOrQueue(sb, {
                    table: TABLES.DIET_SUPPLEMENTS,
                    type: 'insert',
                    id,
                    payload: row
                });
            }
            resetSuppForm();
            renderAll();
            saveToLocalCache();
        } catch (err) {
            console.error('Failed to save supplement:', err);
        }
    },

    // ---- Meal list filter (from the "N× logged" links on the Ingredients tab) ----
    'click #ingList [data-filter-ingredient]': (e, link) => {
        e.preventDefault();
        mealFilterId = link.dataset.filterIngredient;
        renderAll();
        location.hash = 'meals';
        switchTab('meals');                                   // the pane must be visible before scrolling to it
        $('mealFilterBar').scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    'click [data-clear-meal-filter]': () => { mealFilterId = null; renderAll(); },

    // ---- Needs attention card ----
    'click #attentionList [data-skip-day]': async (e, btn) => {
        const day = +btn.dataset.skipDay;
        if (!day) return;

        try {
            const d = new Date(day), p = n => String(n).padStart(2, '0');
            const dayStr = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
            const id = crypto.randomUUID();
            const row = {
                id,
                day: dayStr,
                notes: null,
                created_at: nowStamp()
            };

            writeOrQueue(sb, {
                table: TABLES.DIET_SKIPPED_DAYS,
                type: 'insert',
                id,
                payload: row
            });

            state.skippedDays.unshift(row);
            saveToLocalCache();
            renderAll();

            if (window.setStatus) setStatus('Day marked as skipped.');
        } catch (err) {
            console.error('Failed to skip day:', err);
        }
    },
    'click #attentionList [data-skip-meal]': async (e, btn) => {
        try {
            const id = crypto.randomUUID();
            const row = {
                id,
                eaten_at: new Date(+btn.dataset.skipMeal).toISOString(),
                label: btn.dataset.slotName,
                skipped: true,
                created_at: nowStamp()
            };
            writeOrQueue(sb, { table: TABLES.DIET_MEALS, type: 'insert', id, payload: row });
            state.meals.unshift({ ...row, diet_meal_ingredients: [] });
            saveToLocalCache();
            renderAll();
        } catch (err) {
            console.error('Failed to mark meal not eaten:', err);
        }
    },
    'click #attentionList [data-log-meal]': (e, btn) => {
        resetMealForm();
        $('mealWhen').value = toLocalInput(+btn.dataset.logMeal);
        $('mealLabel').value = btn.dataset.slotName || '';
        renderAll();
        location.hash = 'meals';
    },
    'click #attentionList [data-fine]': async (e, btn) => {
        try {
            const id = crypto.randomUUID();
            const row = {
                id,
                occurred_at: new Date(+btn.dataset.fine).toISOString(),
                symptom: 'Felt fine',
                positive: true,
                created_at: nowStamp()
            };
            state.symptoms.unshift(row);
            renderAll();
            saveToLocalCache();
            writeOrQueue(sb, {
                table: TABLES.DIET_SYMPTOMS,
                type: 'insert',
                id,
                payload: row
            });
        } catch (err) {
            console.error('Failed to log positive entry:', err);
        }
    },
    'click #attentionList [data-log-sym]': (e, btn) => {
        resetSymForm();
        $('symWhen').value = toLocalInput(+btn.dataset.logSym);
        renderAll();
        location.hash = 'symptoms';
    },

    // ---- Predictions controls ----
    'change #predGroup, #predWindow, #predSymptom, #predPain, #predUrgency': () => renderPredictions(state, chipClass),

    'submit #mealForm': async (e) => {
        e.preventDefault();
        try {
            const skipped = $('mealSkipped').checked;
            const picked = skipped ? new Set() : state.picked;          // a meal not eaten has no ingredients
            const fields = { eaten_at: new Date($('mealWhen').value).toISOString(), label: $('mealLabel').value || null,
                notes: $('mealNotes').value || null, skipped,
                meal_size: skipped ? null : ($('mealSize').value || null) };
            if (editMealId) {
                const m = state.meals.find(m => m.id === editMealId);
                if (m) {
                    Object.assign(m, fields);
                    const current = new Set(m.diet_meal_ingredients ? m.diet_meal_ingredients.map(x => x.ingredient_id) : []);
                    const removed = [...current].filter(i => !picked.has(i));
                    const added = [...picked].filter(i => !current.has(i));
                    m.diet_meal_ingredients = [...picked].map(ingredient_id => ({ meal_id: editMealId, ingredient_id }));
                    removed.forEach(ingId => {
                        writeOrQueue(sb, {
                            table: TABLES.DIET_MEAL_INGREDIENTS,
                            type: 'delete',
                            id: `${editMealId}_${ingId}`
                        });
                    });
                    added.forEach(ingId => {
                        writeOrQueue(sb, {
                            table: TABLES.DIET_MEAL_INGREDIENTS,
                            type: 'insert',
                            id: `${editMealId}_${ingId}`,
                            payload: { meal_id: editMealId, ingredient_id: ingId }
                        });
                    });
                }
                writeOrQueue(sb, {
                    table: TABLES.DIET_MEALS,
                    type: 'update',
                    id: editMealId,
                    payload: { ...fields, updated_at: nowStamp() }
                });
            } else {
                const id = crypto.randomUUID();
                const mealIngs = [...picked].map(ingredient_id => ({ meal_id: id, ingredient_id }));
                const row = { id, ...fields, created_at: nowStamp(), diet_meal_ingredients: mealIngs };
                state.meals.unshift(row);
                writeOrQueue(sb, {
                    table: TABLES.DIET_MEALS,
                    type: 'insert',
                    id,
                    payload: { id, ...fields, created_at: nowStamp() }
                });
                mealIngs.forEach(item => {
                    writeOrQueue(sb, {
                        table: TABLES.DIET_MEAL_INGREDIENTS,
                        type: 'insert',
                        id: `${id}_${item.ingredient_id}`,
                        payload: item
                    });
                });
            }
            resetMealForm();
            mealFilterId = null;
            renderAll();
            saveToLocalCache();
        } catch (err) {
            console.error('Failed to save meal:', err);
        }
    },
    'submit #symForm': async (e) => {
        e.preventDefault();
        try {
            const bristol = +$('symBristol').value || null;
            const fields = { occurred_at: new Date($('symWhen').value).toISOString(), symptom: $('symName').value.trim(),
                positive: bristol ? !NEGATIVE_BRISTOL.includes(bristol) : $('symType').value === 'positive', pain: $('symPain').hidden ? null : (+$('symPain').value || null),
                urgency: $('symUrgency').hidden ? null : (+$('symUrgency').value || null), bristol, notes: $('symNotes').value || null };
            if (editSymId) {
                const s = state.symptoms.find(s => s.id === editSymId);
                if (s) Object.assign(s, fields);
                writeOrQueue(sb, {
                    table: TABLES.DIET_SYMPTOMS,
                    type: 'update',
                    id: editSymId,
                    payload: { ...fields, updated_at: nowStamp() }
                });
            } else {
                const id = crypto.randomUUID();
                const row = { id, ...fields, created_at: nowStamp() };
                state.symptoms.unshift(row);
                writeOrQueue(sb, {
                    table: TABLES.DIET_SYMPTOMS,
                    type: 'insert',
                    id,
                    payload: row
                });
            }
            resetSymForm();
            renderAll();
            saveToLocalCache();
        } catch (err) {
            console.error('Failed to save symptom:', err);
        }
    },
    'click #exportTimelineBtn, #copyTimelineBtn': async (e, btn) => {
        const status = $('exportStatus');
        const say = msg => { if (status) status.textContent = msg; if (window.setStatus) window.setStatus(msg); };
        say('Preparing export…');
        try {
            say(await exportTimelineCsv(sb, state.ingredients, btn.id === 'copyTimelineBtn' ? 'copy' : 'download'));
        } catch (err) {
            console.error('Export failed:', err);
            say('Could not export: ' + (err.message || err));
        }
    },
    'click #elimination-tabs .tab': (e, btn) => {
        if (btn.dataset.tab) location.hash = btn.dataset.tab;
    }
});

initEliminations(sb);
initConversion(sb, loadAll);

window.addEventListener('hashchange', () => switchTab(tabFromHash()));
if (document.getElementById('elimination-tabs')) {
    switchTab(tabFromHash());
}

function renderAll() {
    renderIngredients(); renderMealPicker();
    if (mealFilterId && !state.ingredients.some(i => i.id === mealFilterId)) mealFilterId = null;   // ingredient was deleted
    const shownMeals = mealFilterId
        ? state.meals.filter(m => (m.diet_meal_ingredients || []).some(x => x.ingredient_id === mealFilterId))
        : state.meals;
    $('mealList').innerHTML = shownMeals.map(mealHtml).join('') || (mealFilterId ? '<p>No logged meals contain this ingredient.</p>' : '<p>No meals yet.</p>');
    const bar = $('mealFilterBar');
    bar.hidden = !mealFilterId;
    if (mealFilterId) {
        const ing = state.ingredients.find(i => i.id === mealFilterId);
        bar.innerHTML = `<span class="note">Showing ${shownMeals.length} meal${shownMeals.length === 1 ? '' : 's'} with <strong>${esc(ing.name)}</strong></span>
            <button type="button" class="button-inline button-ghost" data-clear-meal-filter>Clear filter</button>`;
    }
    $('symList').innerHTML = state.symptoms.map(symHtml).join('') || '<p>No symptoms yet.</p>';
    renderSupplements();
    renderConversion(state);
    renderTimeline();
    renderAttention(state);
    renderPredictions(state, chipClass);
    saveToLocalCache();
}

$('mealWhen').value = nowLocal(); $('symWhen').value = nowLocal(); $('suppWhen').value = nowLocal(); setSymType();

window.addEventListener('sync:flushed', () => {
    loadAll();
});

initAppPage(() => {
    if (sb) initSync(sb);
    loadAll();
});
