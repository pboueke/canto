/**
 * Build a mask of code characters vs. comments/strings so Groovy block lookup
 * and brace matching ignore comments (`//`, `/* ... * /`) and string literals
 * (`'...'`, `"..."`).
 */
function stripCommentsAndStringsPreservingLength(contents) {
  const chars = new Array(contents.length);
  let i = 0;
  while (i < contents.length) {
    const ch = contents[i];
    const next = contents[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      chars[i++] = ' ';
      chars[i++] = ' ';
      while (i < contents.length && contents[i] !== '\n') {
        chars[i++] = ' ';
      }
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      chars[i++] = ' ';
      chars[i++] = ' ';
      while (i < contents.length) {
        if (contents[i] === '*' && contents[i + 1] === '/') {
          chars[i++] = ' ';
          chars[i++] = ' ';
          break;
        }
        chars[i] = contents[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    // Single- or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      chars[i++] = ' ';
      while (i < contents.length) {
        if (contents[i] === '\\' && i + 1 < contents.length) {
          chars[i++] = ' ';
          chars[i++] = ' ';
          continue;
        }
        const cur = contents[i];
        chars[i] = cur === '\n' ? '\n' : ' ';
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }
    chars[i] = ch;
    i += 1;
  }
  return chars.join('');
}

function findNamedBlock(contents, blockName, searchStart = 0, searchEnd = contents.length) {
  const sanitized = stripCommentsAndStringsPreservingLength(contents);
  const matches = [];
  let candidate = sanitized.indexOf(blockName, searchStart);
  while (candidate !== -1 && candidate < searchEnd) {
    const previous = candidate === 0 ? '' : sanitized[candidate - 1];
    let cursor = candidate + blockName.length;
    while (cursor < searchEnd && /\s/.test(sanitized[cursor])) cursor += 1;
    const hasWordBoundary = previous === '' || !/[A-Za-z0-9_]/.test(previous);
    if (hasWordBoundary && sanitized[cursor] === '{') matches.push(candidate);
    candidate = sanitized.indexOf(blockName, candidate + blockName.length);
  }

  if (matches.length !== 1) {
    throw new Error(`expected exactly one ${blockName} block, found ${matches.length}`);
  }

  const start = matches[0];
  const openBrace = sanitized.indexOf('{', start);
  let depth = 0;
  for (let index = openBrace; index < searchEnd; index += 1) {
    if (sanitized[index] === '{') depth += 1;
    if (sanitized[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return { start, openBrace, end: index + 1 };
      }
    }
  }

  throw new Error(`expected a complete ${blockName} block`);
}

function findReleaseBuildType(contents) {
  let buildTypes;
  try {
    buildTypes = findNamedBlock(contents, 'buildTypes');
    return findNamedBlock(contents, 'release', buildTypes.openBrace + 1, buildTypes.end - 1);
  } catch (error) {
    throw new Error(`Unable to locate Android release buildType: ${error.message}`);
  }
}

module.exports = { findNamedBlock, findReleaseBuildType };
