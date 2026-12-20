import { X509Certificate } from 'node:crypto';
import { makeLocalEndpointCertificate } from '@inkeep/openknowledge-core/server';
import { describe, expect, it } from 'vitest';
import {
  type CertificateErrorListener,
  type CertificateVerifyingSession,
  type DeliveredLocalEndpointCertificate,
  installLocalEndpointCertificatePin,
} from './local-endpoint-certificate-pin.ts';

const ACCEPT = 0;
const REFUSE = -2;
const ENGINE = -3;

type VerifyProc = Parameters<CertificateVerifyingSession['setCertificateVerifyProc']>[0];

function installedPin(deliveredCertificate: () => DeliveredLocalEndpointCertificate) {
  const installed: VerifyProc[] = [];
  const listeners: CertificateErrorListener[] = [];
  const session: CertificateVerifyingSession = {
    setCertificateVerifyProc: (proc) => {
      installed.push(proc);
    },
  };
  const verify = (hostname: string, pem: string): number => {
    expect(installed).toHaveLength(1);
    const [proc] = installed;
    let answer: number | undefined;
    proc?.({ hostname, certificate: { data: pem } }, (result) => {
      answer = result;
    });
    return answer ?? Number.NaN;
  };
  const answerCertificateError = (url: string, pem: string, from: unknown = session) => {
    expect(listeners).toHaveLength(1);
    const answers: boolean[] = [];
    let defaultPrevented = false;
    listeners[0]?.(
      { preventDefault: () => (defaultPrevented = true) },
      { session: from },
      url,
      'net::ERR_CERT_AUTHORITY_INVALID',
      { data: pem },
      (isTrusted) => answers.push(isTrusted),
    );
    return { defaultPrevented, answers };
  };
  installLocalEndpointCertificatePin({
    session,
    onCertificateError: (listener) => listeners.push(listener),
    deliveredCertificate,
  });
  return { verify, answerCertificateError };
}

function delivered(pem: string) {
  return { fingerprint256: new X509Certificate(pem).fingerprint256 };
}

describe('installLocalEndpointCertificatePin', () => {
  const endpoint = makeLocalEndpointCertificate().certificatePem;
  const other = makeLocalEndpointCertificate().certificatePem;

  it('accepts the endpoint’s delivered certificate on 127.0.0.1', () => {
    const { verify } = installedPin(() => delivered(endpoint));
    expect(verify('127.0.0.1', endpoint)).toBe(ACCEPT);
  });

  it('refuses any other certificate on 127.0.0.1', () => {
    const { verify } = installedPin(() => delivered(endpoint));
    expect(verify('127.0.0.1', other)).toBe(REFUSE);
  });

  it('refuses every certificate on 127.0.0.1 while none has been delivered', () => {
    const { verify } = installedPin(() => null);
    expect(verify('127.0.0.1', endpoint)).toBe(REFUSE);
    expect(verify('127.0.0.1', other)).toBe(REFUSE);
  });

  it('gives the engine’s own answer for every other host', () => {
    const { verify } = installedPin(() => delivered(endpoint));
    expect(verify('localhost', endpoint)).toBe(ENGINE);
    expect(verify('example.com', other)).toBe(ENGINE);
  });

  it('judges against the certificate delivered at the time of the check', () => {
    let current = delivered(endpoint);
    const { verify } = installedPin(() => current);
    current = delivered(other);
    expect(verify('127.0.0.1', other)).toBe(ACCEPT);
    expect(verify('127.0.0.1', endpoint)).toBe(REFUSE);
  });

  describe('when the engine reports a certificate error', () => {
    const trusted = { defaultPrevented: true, answers: [true] };
    const leftToTheEngine = { defaultPrevented: false, answers: [] };

    it('trusts the delivered certificate for requests and sockets to the endpoint', () => {
      const { answerCertificateError } = installedPin(() => delivered(endpoint));
      expect(answerCertificateError('https://127.0.0.1:4100/v1/local/account', endpoint)).toEqual(
        trusted,
      );
      expect(answerCertificateError('wss://127.0.0.1:4100/v1/local/events', endpoint)).toEqual(
        trusted,
      );
    });

    it('leaves another certificate, host or session to the engine', () => {
      const { answerCertificateError } = installedPin(() => delivered(endpoint));
      expect(answerCertificateError('https://127.0.0.1:4100/', other)).toEqual(leftToTheEngine);
      expect(answerCertificateError('https://localhost:4100/', endpoint)).toEqual(leftToTheEngine);
      expect(answerCertificateError('https://127.0.0.1:4100/', endpoint, {})).toEqual(
        leftToTheEngine,
      );
    });

    it('leaves every certificate to the engine while none has been delivered', () => {
      const { answerCertificateError } = installedPin(() => null);
      expect(answerCertificateError('https://127.0.0.1:4100/', endpoint)).toEqual(leftToTheEngine);
    });

    it('judges against the certificate delivered after the listener was installed', () => {
      let current: DeliveredLocalEndpointCertificate = null;
      const { answerCertificateError } = installedPin(() => current);
      current = delivered(endpoint);
      expect(answerCertificateError('https://127.0.0.1:4100/', endpoint)).toEqual(trusted);
    });
  });
});
