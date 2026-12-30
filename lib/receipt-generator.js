"use strict";

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function moneyNgn(value) {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new TypeError("Receipt amounts must be non-negative integer naira values.");
  return "₦" + amount.toLocaleString("en-NG");
}

function buildCustomerOrderReceiptHtml(order, options = {}) {
  if (!order || typeof order !== "object") throw new TypeError("A valid order is required.");
  if (options.paymentConfirmed !== true) throw new Error("A receipt can only be generated after payment is confirmed.");
  if (!order.orderNumber || !order.paidAt) throw new Error("The order is missing its confirmed payment reference or paid date.");
  if (!Array.isArray(order.items) || order.items.length === 0) throw new Error("The order has no receipt line items.");

  const rows = order.items.map(item => {
    const quantity = Number(item.qty);
    const price = Number(item.price);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || !Number.isSafeInteger(price) || price < 0) {
      throw new TypeError("Receipt line item values are invalid.");
    }
    return "<tr><td>" + escapeHtml(item.name || "Item") + "</td><td>" + quantity +
      "</td><td>" + moneyNgn(price) + "</td><td>" + moneyNgn(price * quantity) + "</td></tr>";
  }).join("");

  const brand = escapeHtml(options.brandName || "ChowOnCampus");
  const merchant = escapeHtml(order.restaurantName || "Campus merchant");
  const customer = escapeHtml(order.customerName || "Customer");
  const receiptNumber = escapeHtml("COC-R-" + order.orderNumber);
  const paidDate = escapeHtml(new Date(order.paidAt).toLocaleString("en-NG", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos"
  }));
  const paymentMethod = escapeHtml(order.paymentMethod === "foodback" ? "FoodBack" : "Bank transfer — merchant verified");
  const total = moneyNgn(order.total);
  const subtotal = moneyNgn(order.subtotal);
  const delivery = moneyNgn(order.deliveryFee);
  const roomDelivery = moneyNgn(order.roomDeliveryFee || 0);
  const serviceFee = moneyNgn(order.paymentFee || 0);

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${brand} receipt ${receiptNumber}</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:28px;background:#f3f5f4;color:#17231d;font:15px/1.5 Arial,sans-serif}
.receipt{max-width:720px;margin:0 auto;background:#fff;padding:32px;border:1px solid #dce5df;border-radius:14px}
header{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;border-bottom:2px solid #0b6844;padding-bottom:18px}
h1{margin:0;color:#075b3c;font-size:25px}.muted{color:#65746b}.paid{font-weight:700;color:#087443;border:1px solid #9bd1b4;padding:6px 12px;border-radius:30px}
.meta{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:22px 0}.meta div{padding:12px;background:#f6f8f6;border-radius:8px}
.meta strong{display:block;font-size:12px;color:#65746b;margin-bottom:4px}
table{width:100%;border-collapse:collapse;margin:20px 0}th,td{text-align:left;padding:11px 8px;border-bottom:1px solid #e5ebe7}th{font-size:12px;color:#65746b}
th:nth-child(n+2),td:nth-child(n+2){text-align:right}.totals{margin-left:auto;max-width:320px}.total{font-size:20px;font-weight:700;color:#075b3c;border-top:2px solid #0b6844;padding-top:12px}
footer{margin-top:28px;border-top:1px solid #e5ebe7;padding-top:14px;color:#65746b;font-size:12px}
.actions{max-width:720px;margin:14px auto;display:flex;justify-content:flex-end;gap:10px}button{border:0;border-radius:8px;padding:11px 16px;background:#075b3c;color:white;font-weight:700;cursor:pointer}
@media(max-width:520px){body{padding:10px}.receipt{padding:18px}.meta{grid-template-columns:1fr}header{flex-direction:column}}
@media print{body{padding:0;background:#fff}.receipt{border:0;border-radius:0;max-width:none}.actions{display:none}}
</style></head><body><main class="receipt">
<header><div><h1>${brand}</h1><div class="muted">Official order payment receipt</div></div><span class="paid">PAID</span></header>
<section class="meta">
<div><strong>RECEIPT NUMBER</strong>${receiptNumber}</div>
<div><strong>PAYMENT DATE</strong>${paidDate}</div>
<div><strong>CUSTOMER</strong>${customer}</div>
<div><strong>MERCHANT</strong>${merchant}</div>
<div><strong>ORDER NUMBER</strong>${escapeHtml(order.orderNumber)}</div>
<div><strong>PAYMENT METHOD</strong>${paymentMethod}</div>
</section>
<table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table>
<section class="totals">
<p>Subtotal <strong style="float:right">${subtotal}</strong></p>
<p>Delivery <strong style="float:right">${delivery}</strong></p>
<p>Room delivery <strong style="float:right">${roomDelivery}</strong></p>
<p>Student service fee <strong style="float:right">${serviceFee}</strong></p>
<p class="total">Total paid <span style="float:right">${total}</span></p>
</section>
<footer>This receipt confirms the order payment status recorded by ChowOnCampus. Keep it for your records. For questions, contact chowoncampus@gmail.com.</footer>
</main><div class="actions"><button type="button" onclick="window.print()">Print / Save as PDF</button></div></body></html>`;
}

module.exports = { buildCustomerOrderReceiptHtml, escapeHtml };
