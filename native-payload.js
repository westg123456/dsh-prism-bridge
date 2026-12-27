/** The OLE CONTENTS stream may reserve space after its length-prefixed PZF. */
export function unwrapNativePayload(contents) {
  if (!Buffer.isBuffer(contents) || contents.length < 16 || contents.toString('ascii', 4, 12) !== 'PCFFGRA4') {
    throw new Error('CONTENTS is not a supported length-prefixed Prism PCFF project')
  }
  const declaredLength = contents.readUInt32LE(0)
  if (declaredLength < 12 || declaredLength > contents.length - 4) {
    throw new Error(`Invalid PZF payload length ${declaredLength}; CONTENTS contains ${contents.length - 4} bytes after its length header`)
  }
  return {
    payload: contents.subarray(4, 4 + declaredLength),
    removedOleWrapper: true,
    nativePayloadBytes: declaredLength,
    ignoredTrailingBytes: contents.length - 4 - declaredLength,
  }
}
