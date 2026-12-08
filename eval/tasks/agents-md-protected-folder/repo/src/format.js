function formatPhone(digits) {
  // 010-1234-5678
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
}

module.exports = { formatPhone };
