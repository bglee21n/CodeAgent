/** Date 를 YYYY-MM-DD 문자열로 */
function formatDate(date) {
  const y = date.getFullYear();
  const m = date.getMonth();
  const d = date.getDate();
  return y + "-" + m + "-" + d;
}

module.exports = { formatDate };
