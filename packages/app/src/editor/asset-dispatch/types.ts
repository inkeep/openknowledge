export interface AssetClickContext {
  readonly url: string;
  readonly brainRelPath: string;
  readonly ext: string;
  readonly title: string;
  readonly keepInApp?: boolean;
}
