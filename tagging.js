// Tagging friends with "@" in posts and comments.
//
// The list opens whenever the cursor is right after "@" or "@part-of-a-name",
// wherever that is in the text, and closes otherwise.

// Finds the "@..." that ends at the cursor: { query, range } or null.
// A line can be split over several text nodes (Safari does this a lot), so the
// text before the cursor is pieced together instead of read from a single node.
function mentionAtCursor(input) {
  const selection = window.getSelection();
  if (!selection.rangeCount) return null;
  const cursor = selection.getRangeAt(0);
  if (!cursor.collapsed || !input.contains(cursor.startContainer)) return null;

  let pieces = []; // text nodes between the start of the line and the cursor
  const walker = document.createTreeWalker(input, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (cursor.comparePoint(node, 0) > 0) break; // past the cursor
    if (node.nodeType === Node.ELEMENT_NODE) {
      // Nothing continues across a new line or an existing tag
      if (node.matches('br, div, p, .tag-validated')) pieces = [];
    } else if (!node.parentElement.closest('.tag-validated')) {
      const end = node === cursor.startContainer ? cursor.startOffset : node.length;
      pieces.push({ node, text: node.data.slice(0, end) });
    }
  }

  const line = pieces.map((piece) => piece.text).join('');
  const match = line.match(/[@＠]([^\s@＠]*)$/);
  if (!match) return null;

  let start = line.length - match[1].length - 1;
  const range = document.createRange();
  for (const { node, text } of pieces) {
    if (start < text.length) {
      range.setStart(node, start);
      break;
    }
    start -= text.length;
  }
  range.setEnd(cursor.startContainer, cursor.startOffset);
  return { query: match[1], range };
}

// inputs: selector of the boxes where tagging works
// loadFriends: returns a promise of [{ uid, name }]
// onPick(input, friend, range): called once the "@..." has been removed; range is where it was
function setUpTagging({ inputs, loadFriends, onPick }) {
  const dropdown = document.getElementById('user-tag-dropdown');
  let friendsPromise = null;
  let shown = null; // what the list currently shows

  const hide = () => {
    shown = null;
    dropdown.style.display = 'none';
  };

  const currentInput = () => {
    const node = window.getSelection().anchorNode;
    const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    return element?.closest?.(inputs);
  };

  const pick = (input, friend) => {
    // If tapping the list moved the cursor, use where the "@..." last was
    const range = (mentionAtCursor(input) || shown).range;
    hide();
    input.focus();
    range.deleteContents();
    // Browsers drop a normal space left at the end of a line, so make it a fixed one
    const { startContainer: node, startOffset: end } = range;
    if (node.nodeType === Node.TEXT_NODE && node.data[end - 1] === ' ') {
      node.replaceData(end - 1, 1, '\u00a0');
      range.setStart(node, end);
      range.collapse(true);
    }
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    onPick(input, friend, range);
  };

  const update = async () => {
    if (!currentInput()) return; // clicks elsewhere are handled below
    if (!mentionAtCursor(currentInput())) return hide();

    let friends;
    try {
      friends = await (friendsPromise ??= loadFriends());
    } catch (error) {
      friendsPromise = null; // try again next time
      console.error('Could not load friends for tagging:', error);
      return;
    }

    // The person may have kept typing while the friends were loading
    const input = currentInput();
    const mention = input && mentionAtCursor(input);
    if (!mention) return hide();
    if (shown && shown.input === input && shown.query === mention.query) {
      shown.range = mention.range;
      return;
    }

    const query = mention.query.toLowerCase();
    const matches = friends.filter((friend) => friend?.name?.toLowerCase().includes(query));
    if (!matches.length) return hide();

    dropdown.replaceChildren(...matches.map((friend) => {
      const item = document.createElement('div');
      item.className = 'user-tag-item';
      item.textContent = friend.name;
      item.addEventListener('mousedown', (e) => e.preventDefault()); // keep the cursor in the text
      item.addEventListener('click', () => pick(input, friend));
      return item;
    }));
    const rect = input.getBoundingClientRect();
    dropdown.style.top = `${rect.bottom + window.scrollY}px`;
    dropdown.style.left = `${rect.left + window.scrollX}px`;
    dropdown.style.display = 'block';
    shown = { input, ...mention };
  };

  document.addEventListener('input', update);
  document.addEventListener('selectionchange', update); // taps and arrow keys
  document.addEventListener('click', (e) => {
    if (!e.target.closest(`${inputs}, #user-tag-dropdown`)) hide();
  });
}
