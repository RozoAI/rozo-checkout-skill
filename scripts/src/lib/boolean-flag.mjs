// A boolean option may be bare or carry a literal true/false. Agents often
// pass the value as its own argument. Never turn a denial into permission.
export function booleanFlag(argv, index, ErrorType) {
  const token = argv[index];
  const equal = token.indexOf('=');
  let value;
  if (equal !== -1) {
    value = token.slice(equal + 1);
  } else if (/^(?:true|false|on|off|yes|no|0|1)$/i.test(argv[index + 1] ?? '')) {
    value = argv[++index];
  }
  if (value !== undefined && value !== 'true' && value !== 'false') {
    throw new ErrorType('BAD_VALUE', `${token.split('=')[0]} accepts only true or false.`);
  }
  return { enabled: value !== 'false', index };
}
