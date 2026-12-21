const User = require('../user/user.model');
const fx = require('../catalog/fx.service');

function money(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * Quote a listed price in the payer's preferred currency.
 * Invoices charge `amount`/`currency`; tutor payouts still use listAmount/listCurrency.
 */
async function priceForPayer(listAmount, listCurrency, payerUserId) {
  const from = String(listCurrency || 'USD').toUpperCase();
  const amount = money(listAmount);
  const user = payerUserId ? await User.findById(payerUserId).select('preferredCurrency').lean() : null;
  const to = String(user?.preferredCurrency || from).toUpperCase() || from;
  if (!amount || from === to) {
    return { amount, currency: from, listAmount: amount, listCurrency: from, fxRate: 1 };
  }
  const rates = await fx.getRates();
  const converted = fx.convert(amount, from, to, rates);
  if (converted == null) {
    return { amount, currency: from, listAmount: amount, listCurrency: from, fxRate: 1 };
  }
  return {
    amount: money(converted),
    currency: to,
    listAmount: amount,
    listCurrency: from,
    fxRate: amount ? money(converted / amount) : 1,
    fxAt: new Date(),
  };
}

function invoiceFields(priced = {}) {
  return {
    amount: priced.amount,
    currency: priced.currency,
    listAmount: priced.listAmount,
    listCurrency: priced.listCurrency,
    fxRate: priced.fxRate || 1,
    fxAt: priced.fxAt,
  };
}

async function createPayerInvoice(paymentRepo, data) {
  const priced = await priceForPayer(data.amount, data.currency, data.payerUserId);
  return paymentRepo.createPayment({ ...data, ...invoiceFields(priced) });
}

module.exports = { money, priceForPayer, invoiceFields, createPayerInvoice };
