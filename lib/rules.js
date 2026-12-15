export function charge(mode, rate, quantity, price) {
  if (!['unit','percent'].includes(mode) || !Number.isSafeInteger(rate) || rate < 0 || (mode === 'percent' && rate > 10000) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100000 || !Number.isSafeInteger(price) || price < 0 || price > 10000000000) throw Error('Некорректные количество, цена или ставка');
  const value = mode === 'unit' ? rate * quantity : Math.round(price * quantity * rate / 10000);
  if (!Number.isSafeInteger(value)) throw Error('Сумма слишком велика');
  return value;
}
