export interface PasskeyCredential {
  readonly rpId: string | undefined;
  readonly credentialId: string;
  readonly response: Record<string, unknown>;
}

function decodeBase64Url(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return Uint8Array.from(bytes, (byte) => byte.charCodeAt(0)).buffer;
}

function encodeBase64Url(value: ArrayBuffer): string {
  let bytes = '';
  for (const byte of new Uint8Array(value)) bytes += String.fromCharCode(byte);
  return btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeDescriptors(descriptors: PublicKeyCredentialDescriptorJSON[] | undefined) {
  return descriptors?.map(({ id, type, transports }) => ({
    id: decodeBase64Url(id),
    type: type as PublicKeyCredentialType,
    transports: transports as AuthenticatorTransport[] | undefined,
  }));
}

function decodeExtensions(json: AuthenticationExtensionsClientInputsJSON | undefined):
AuthenticationExtensionsClientInputs | undefined {
  if (!json) return undefined;

  const { largeBlob, prf, ...other } = json;
  const decodePrfValues = ({ first, second }: AuthenticationExtensionsPRFValuesJSON) => ({
    first: decodeBase64Url(first),
    second: second === undefined ? undefined : decodeBase64Url(second),
  });
  return {
    ...other,
    largeBlob: largeBlob && {
      ...largeBlob,
      write: largeBlob.write === undefined ? undefined : decodeBase64Url(largeBlob.write),
    },
    prf: prf && {
      eval: prf.eval && decodePrfValues(prf.eval),
      evalByCredential: prf.evalByCredential && Object.fromEntries(
        Object.entries(prf.evalByCredential).map(([id, values]) => [id, decodePrfValues(values)]),
      ),
    },
  };
}

function serializeCredential(
  credential: PublicKeyCredential,
  rpId: string | undefined,
  serializeResponse: () => Record<string, unknown>,
): PasskeyCredential {
  const response = typeof credential.toJSON === 'function'
    ? { ...credential.toJSON() }
    : {
        id: credential.id,
        rawId: encodeBase64Url(credential.rawId),
        type: credential.type,
        authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
        clientExtensionResults: JSON.parse(JSON.stringify(
          credential.getClientExtensionResults(),
          (_key, value: unknown) => value instanceof ArrayBuffer ? encodeBase64Url(value) : value,
        )),
        response: serializeResponse(),
      };
  return { rpId, credentialId: credential.id, response };
}

function requirePasskeySupport(): void {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) {
    throw new Error('Passkeys are unavailable in this browser or on this origin.');
  }
}

export async function createPasskeyCredential(optionsJson: Record<string, unknown>): Promise<PasskeyCredential> {
  requirePasskeySupport();
  const options = optionsJson as unknown as PublicKeyCredentialCreationOptionsJSON;
  const publicKey = typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function'
    ? PublicKeyCredential.parseCreationOptionsFromJSON(options)
    : {
        ...options,
        attestation: options.attestation as AttestationConveyancePreference | undefined,
        challenge: decodeBase64Url(options.challenge),
        user: { ...options.user, id: decodeBase64Url(options.user.id) },
        excludeCredentials: decodeDescriptors(options.excludeCredentials),
        extensions: decodeExtensions(options.extensions),
      };

  const credential = await navigator.credentials.create({ publicKey });
  if (!(credential instanceof PublicKeyCredential)) throw new Error('No passkey was created.');
  return serializeCredential(credential, options.rp?.id, () => {
    const response = credential.response as AuthenticatorAttestationResponse;
    const publicKey = response.getPublicKey?.();
    const authenticatorData = response.getAuthenticatorData?.();
    return {
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
      attestationObject: encodeBase64Url(response.attestationObject),
      authenticatorData: authenticatorData && encodeBase64Url(authenticatorData),
      publicKey: publicKey ? encodeBase64Url(publicKey) : undefined,
      publicKeyAlgorithm: response.getPublicKeyAlgorithm?.(),
      transports: response.getTransports?.(),
    };
  });
}

export async function getPasskeyAssertion(optionsJson: Record<string, unknown>): Promise<PasskeyCredential> {
  requirePasskeySupport();
  const options = optionsJson as unknown as PublicKeyCredentialRequestOptionsJSON;
  const publicKey = typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function'
    ? PublicKeyCredential.parseRequestOptionsFromJSON(options)
    : {
        ...options,
        challenge: decodeBase64Url(options.challenge),
        allowCredentials: decodeDescriptors(options.allowCredentials),
        userVerification: options.userVerification as UserVerificationRequirement | undefined,
        extensions: decodeExtensions(options.extensions),
      };

  const credential = await navigator.credentials.get({ publicKey });
  if (!(credential instanceof PublicKeyCredential)) throw new Error('No passkey was selected.');
  return serializeCredential(credential, options.rpId, () => {
    const response = credential.response as AuthenticatorAssertionResponse;
    return {
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
      authenticatorData: encodeBase64Url(response.authenticatorData),
      signature: encodeBase64Url(response.signature),
      ...(response.userHandle ? { userHandle: encodeBase64Url(response.userHandle) } : {}),
    };
  });
}

export async function signalUnknownPasskey(
  rpId: string | undefined,
  credentialId: string | undefined,
): Promise<void> {
  if (!rpId || !credentialId) return;
  if (typeof PublicKeyCredential !== 'undefined' && 'signalUnknownCredential' in PublicKeyCredential) {
    try {
      await PublicKeyCredential.signalUnknownCredential({ rpId, credentialId });
    } catch {
      // The browser may decline the signal.
    }
  }
}
