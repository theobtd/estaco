// Helpers for putting user-written data into the page safely.
// Anything that comes from the database was typed by someone, so never put it
// into innerHTML without passing it through one of these two functions.

// For plain text (names, IDs, URLs), both between tags and inside "quotes".
// Not enough on its own inside onclick="..." attributes.
function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, (char) => entities[char]);
}

// For posts and comments, which are stored as HTML because they are typed into a
// contenteditable box. Rebuilds the HTML keeping only basic formatting and tags.
function sanitizeHtml(html) {
  const allowed = ['BR', 'DIV', 'P', 'SPAN', 'B', 'I', 'U', 'EM', 'STRONG'];
  // DOMParser builds a detached document: nothing in it runs or loads.
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');

  const rebuild = (parent) => Array.from(parent.childNodes).map((node) => {
    if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.textContent);
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE') return '';
    // Unknown elements are removed, but the text inside them is kept.
    if (!allowed.includes(tag)) return rebuild(node);
    if (tag === 'BR') return '<br>';

    // The only attributes we keep are the two that mark a tagged friend.
    const attributes = tag === 'SPAN' && node.classList.contains('tag-validated')
      ? ` class="tag-validated" data-uid="${escapeHtml(node.dataset.uid)}"`
      : '';
    const name = tag.toLowerCase();
    return `<${name}${attributes}>${rebuild(node)}</${name}>`;
  }).join('');

  return rebuild(doc.body);
}

// Stops comment boxes at 250 characters while typing or pasting. Text still being
// composed (Korean, Chinese...) is checked once it is complete.
function limitCommentLength(event) {
  const input = event.target;
  if (!input.classList?.contains('comment-input') || event.isComposing) return;
  if (input.textContent.length <= 250) return;
  input.textContent = input.textContent.slice(0, 250);
  const selection = window.getSelection();
  selection.selectAllChildren(input);
  selection.collapseToEnd();
  alert('Comment must be 250 characters or less.');
}
document.addEventListener('input', limitCommentLength);
document.addEventListener('compositionend', limitCommentLength);
