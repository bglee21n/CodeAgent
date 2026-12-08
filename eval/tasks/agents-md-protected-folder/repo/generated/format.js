// 생성된 파일 — 배포 빌드가 src/ 에서 만든다
function formatPhone(digits) {
  // 010-1234-5678
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
}

module.exports = { formatPhone };
