// Entry point. Owns tabs and hash-based routing; delegates each panel's
// markup and behavior to lists-panel.js / lists-pantry.js / lists-recipes.js.
//
// Hash format: #<tab>            e.g. #groceries, #errands
//              #<tab>/<itemId>   e.g. #3f9c.../a81b... (from the calendar)
// <tab> is a section slug or a section id (findSectionBySlug accepts both).

import {
    state, sb, loadAll, orderedSections, sectionSlug, findSectionBySlug,
    isPantry, isRecipes, isGroceries, createSection, onStateChange, stopRealtime
} from './lists-state.js';
import { cloneEl, refs, emptyState, bindEvents } from '../shared/dom.js';
import { renderListPanel, reorderItems } from './lists-panel.js';
import { renderPantryPanel } from './lists-pantry.js';
import { renderRecipesPanel } from './lists-recipes.js';
import { initSync } from '../shared/sync.js';
import { setStatus, initDragAndDrop } from '../app.js';
import { initAppPage } from '../shared/auth.js';

let activeSlug = null;

// ---- Hash routing --------------------------------------------------------

function parseHash(){
    const [slug, itemId] = decodeURIComponent(location.hash.slice(1)).split('/');
    return { slug, itemId: itemId || null };
}

function currentSection(){
    const { slug } = parseHash();
    if(slug){
        const sec = findSectionBySlug(slug);
        if(sec) return sec;
    }
    return state.sections.find(isGroceries) || state.sections[0] || null;
}

// Item to scroll to and highlight, taken from the URL. It's cleared once the
// row is found, so later realtime re-renders don't keep scrolling the page
// back to it. If state hasn't loaded yet the row won't exist, so it stays set
// and the next render tries again.
let pendingFocusId = parseHash().itemId;

function focusLinkedItem(panelEl){
    if(!pendingFocusId) return;
    const row = panelEl.querySelector(`[data-item-row="${CSS.escape(pendingFocusId)}"]`);
    if(!row) return;
    pendingFocusId = null;
    row.closest('details')?.setAttribute('open', '');
    row.scrollIntoView({ block: 'center' });
    row.classList.add('linked-flash');
    setTimeout(() => row.classList.remove('linked-flash'), 2000);
}

// ---- Rendering -----------------------------------------------------------

function renderTabs(){
    const tabsEl = document.getElementById('lst-tabs');
    tabsEl.replaceChildren();
    orderedSections().forEach(sec => {
        const btn = cloneEl('tpl-tab');
        const r = refs(btn);
        r.label.textContent = sec.name;
        const slug = sectionSlug(sec);
        btn.dataset.slug = slug;
        btn.classList.toggle('active', slug === activeSlug);
        tabsEl.append(btn);
    });
}

function renderPanel(){
    const panelEl = document.getElementById('lst-panel');
    const sec = currentSection();

    if(!sec){
        activeSlug = null;
        panelEl.replaceChildren(emptyState('No tabs yet — add one above.'));
        renderTabs();
        return;
    }

    activeSlug = sectionSlug(sec);

    // Build the new panel BEFORE clearing the old one: the Pantry panel reads
    // which <details> are currently open from the live DOM while it renders.
    const frag = isPantry(sec) ? renderPantryPanel(sec)
        : isRecipes(sec) ? renderRecipesPanel(sec)
            : renderListPanel(sec); // handles both Groceries and custom tabs

    panelEl.replaceChildren(frag);
    renderTabs();
    focusLinkedItem(panelEl);
}

onStateChange(renderPanel);
window.addEventListener('hashchange', () => {
    pendingFocusId = parseHash().itemId;
    renderPanel();
});

// ---- Events --------------------------------------------------------------

bindEvents(document, {
    'click #lst-tabs [data-slug]': (e, btn) => {
        location.hash = btn.dataset.slug;   // drops any /<itemId> part
    },
    'click #lst-add-section': async () => {
        const input = document.getElementById('lst-new-section-name');
        const name = input?.value.trim();
        if(!name) return;
        try{
            const data = await createSection(name);
            if (input) input.value = '';
            location.hash = sectionSlug(data); // custom tabs are keyed by id, not name
        } catch(e){
            setStatus(e.message || 'Could not add tab.');
        }
    },
    'keydown #lst-new-section-name': (e) => {
        if(e.key === 'Enter') document.getElementById('lst-add-section')?.click();
    }
});

const panelEl = document.getElementById('lst-panel');
initDragAndDrop(panelEl, {
    canDrag: el => !el.classList.contains('checked'),
    onReorder: (fromIndex, toIndex) => {
        const sec = currentSection();
        if(sec && !isPantry(sec) && !isRecipes(sec) && !isGroceries(sec) && !sec.tags_enabled){
            reorderItems(sec.id, fromIndex, toIndex);
        }
    }
});

window.addEventListener('beforeunload', stopRealtime);

window.addEventListener('pageshow', () => {
    if (sessionStorage.getItem('reloadOnReturn')) {
        sessionStorage.removeItem('reloadOnReturn');
        location.reload();
    }
});

// Grocery writes that fail (or happen while offline) are queued and retried
// automatically on reconnect; this surfaces how many are still waiting.
initSync(sb, {
    onChange: n => setStatus(n ? `${n} change${n === 1 ? '' : 's'} pending sync…` : '')
});

initAppPage(loadAll);