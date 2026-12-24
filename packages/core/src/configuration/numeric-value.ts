export function isRepresentableNumber(source: string): boolean {
  const value = Number(source)
  if (!Number.isFinite(value)) return false
  if (value !== 0 && (Number.isSafeInteger(value) || !Number.isInteger(value))) return true
  const [mantissa, exponent = '0'] = source.toLowerCase().split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  const digits = (whole.replace('-', '') + fraction).replace(/^0+/, '')
  if (!digits) return true
  if (value === 0) return false
  let end = digits.length
  while (digits[end - 1] === '0') end--
  const significant = digits.slice(0, end)
  const scale = Number(exponent) - fraction.length + digits.length - significant.length
  // Non-integral JSON values may round to a finite double, even to an integer.
  if (scale < 0) return true
  // A finite double's integral decimal expansion has at most 309 digits.
  if (significant.length + scale > 309) return false
  const exact = `${value < 0 ? '-' : ''}${significant}${'0'.repeat(scale)}`
  return integerToDecimal(value) === exact
}

export function integerToDecimal(value: number): string {
  if (Math.abs(value) < 1e21) return value.toFixed(0)
  // Number#toString(10) can shorten an integer's exact decimal expansion.
  // Convert its exact binary digits in bounded base-10 chunks instead. This
  // also works on older Hermes runtimes without BigInt (at most 1024 bits).
  const chunks = [0]
  for (const bit of Math.abs(value).toString(2)) {
    let carry = Number(bit)
    for (let index = 0; index < chunks.length; index++) {
      const next = chunks[index] * 2 + carry
      chunks[index] = next % 10000000
      carry = Math.floor(next / 10000000)
    }
    if (carry) chunks.push(carry)
  }
  const mostSignificant = chunks.pop()!
  return `${value < 0 ? '-' : ''}${mostSignificant}${chunks
    .reverse()
    .map((chunk) => String(chunk).padStart(7, '0'))
    .join('')}`
}
