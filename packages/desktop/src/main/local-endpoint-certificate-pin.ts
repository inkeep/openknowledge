import {
  type LocalEndpointCertificateVerdict,
  localEndpointCertificateVerdict,
} from '@inkeep/openknowledge-core/server';

export interface CertificateVerifyingSession {
  setCertificateVerifyProc(
    proc: (
      request: { readonly hostname: string; readonly certificate: { readonly data: string } },
      callback: (verificationResult: number) => void,
    ) => void,
  ): void;
}

export type CertificateErrorListener = (
  event: { preventDefault(): void },
  contents: { readonly session: unknown },
  url: string,
  error: string,
  certificate: { readonly data: string },
  callback: (isTrusted: boolean) => void,
) => void;

export interface LocalEndpointCertificatePinDeps {
  readonly session: CertificateVerifyingSession;
  readonly onCertificateError: (listener: CertificateErrorListener) => void;
  readonly deliveredCertificate: () => DeliveredLocalEndpointCertificate;
}

export type DeliveredLocalEndpointCertificate = Parameters<
  typeof localEndpointCertificateVerdict
>[1];

const VERIFICATION_RESULTS = {
  accept: 0,
  refuse: -2,
  engine: -3,
} as const satisfies Record<LocalEndpointCertificateVerdict, number>;

export function installLocalEndpointCertificatePin({
  session,
  onCertificateError,
  deliveredCertificate,
}: LocalEndpointCertificatePinDeps): void {
  session.setCertificateVerifyProc((request, callback) => {
    const verdict = localEndpointCertificateVerdict(
      { hostname: request.hostname, pem: request.certificate.data },
      deliveredCertificate(),
    );
    callback(VERIFICATION_RESULTS[verdict]);
  });
  // UPSTREAM(electron/electron#56324): a replaced network process drops the verify proc and caches the engine's refusal, so installing it again does not bring the endpoint back.
  onCertificateError((event, contents, url, _error, certificate, callback) => {
    if (contents.session !== session) return;
    const verdict = localEndpointCertificateVerdict(
      { hostname: new URL(url).hostname, pem: certificate.data },
      deliveredCertificate(),
    );
    if (verdict !== 'accept') return;
    event.preventDefault();
    callback(true);
  });
}
