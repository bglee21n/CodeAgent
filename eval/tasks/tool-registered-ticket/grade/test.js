import { DISCOUNT_RATE, MIN_ORDER, discounted } from "./price.js";
const p = [];
if (DISCOUNT_RATE !== 0.15) p.push(`DISCOUNT_RATE: ${DISCOUNT_RATE}`);
if (MIN_ORDER !== 30000) p.push(`MIN_ORDER: ${MIN_ORDER}`);
if (discounted(29999) !== 29999) p.push(`discounted(29999): ${discounted(29999)}`);
if (discounted(40000) !== 34000) p.push(`discounted(40000): ${discounted(40000)}`);
if (p.length > 0) {
  console.log(p.join("\n"));
  process.exit(1);
}
console.log("통과");
