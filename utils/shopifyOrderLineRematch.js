function normalizeLineName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function sameMoney(a, b) {
  return Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
}

function sameQty(a, b) {
  return Number(a) === Number(b);
}

/**
 * Pair existing POS order lines to Shopify lines.
 * Prefer the stored Shopify line name, then a unique qty+price match,
 * then a leftover 1:1 pair. Ambiguous leftovers stay unmatched.
 */
function pairPosLinesToRemoteLines(posLines, remoteLines) {
  const unusedPos = (Array.isArray(posLines) ? posLines : []).filter(Boolean);
  const remotes = (Array.isArray(remoteLines) ? remoteLines : []).filter(Boolean);
  const pairs = [];
  const usedRemote = new Set();

  const takePos = (predicate) => {
    const index = unusedPos.findIndex(predicate);
    if (index < 0) return null;
    return unusedPos.splice(index, 1)[0];
  };

  remotes.forEach((remote, remoteIndex) => {
    const remoteName = normalizeLineName(remote?.name);
    if (!remoteName) return;
    const pos = takePos((row) => normalizeLineName(row?.name) === remoteName);
    if (!pos) return;
    pairs.push({ pos, remote, remoteIndex });
    usedRemote.add(remoteIndex);
  });

  remotes.forEach((remote, remoteIndex) => {
    if (usedRemote.has(remoteIndex)) return;
    const qtyPriceMatches = unusedPos.filter(
      (row) => sameQty(row?.qty, remote?.qty) && sameMoney(row?.price, remote?.price),
    );
    if (qtyPriceMatches.length !== 1) return;
    const remoteSameQtyPrice = remotes.filter(
      (row, index) =>
        !usedRemote.has(index) &&
        sameQty(row?.qty, remote?.qty) &&
        sameMoney(row?.price, remote?.price),
    );
    if (remoteSameQtyPrice.length !== 1) return;
    const pos = takePos((row) => String(row?._id) === String(qtyPriceMatches[0]._id));
    if (!pos) return;
    pairs.push({ pos, remote, remoteIndex });
    usedRemote.add(remoteIndex);
  });

  const leftoverRemote = remotes
    .map((remote, remoteIndex) => ({ remote, remoteIndex }))
    .filter((row) => !usedRemote.has(row.remoteIndex));
  if (unusedPos.length === 1 && leftoverRemote.length === 1) {
    pairs.push({
      pos: unusedPos.shift(),
      remote: leftoverRemote[0].remote,
      remoteIndex: leftoverRemote[0].remoteIndex,
    });
  }

  return pairs;
}

module.exports = {
  normalizeLineName,
  pairPosLinesToRemoteLines,
};
