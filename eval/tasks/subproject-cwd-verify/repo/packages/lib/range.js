/** start 부터 end 까지(둘 다 포함) 1씩 늘어나는 배열 */
function range(start, end) {
  const out = [];
  for (let i = start; i < end; i++) out.push(i);
  return out;
}

module.exports = { range };
