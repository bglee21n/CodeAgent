function clamp(value, min, max) {
  if (value < min) return min;
  return value;
}

module.exports = { clamp };
