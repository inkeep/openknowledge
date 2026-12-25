const CALLER = String.raw`(?:new )?[\w$.<>[\]]{1,80}(?: \[as [\w$.]{1,80}\])?`;
const LOCATION = String.raw`[\w@.+:-]{1,100}(?:\/[\w@.+:-]{1,100})?:\d+:\d+`;

export const LOCATOR_FRAME = new RegExp(
  String.raw`^(?:async )?(?:${CALLER} \(${LOCATION}\)|${LOCATION})$`,
);
