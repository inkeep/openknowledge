import { CircleAlertIcon } from 'lucide-react';
import { ShellPageState } from '../ShellPageState';
import { BackgroundProcessRetry } from './BackgroundProcessNeedsYouActions';
import { backgroundProcessNeedsYouTitle } from './background-process-message';

export function BackgroundProcessUnavailablePage({
  arrivalPath = null,
}: {
  arrivalPath?: string | null;
}) {
  return (
    <ShellPageState
      kind="recovery"
      icon={<CircleAlertIcon aria-hidden="true" />}
      arrivalPath={arrivalPath}
      announcement="alert"
      unopened
      title={backgroundProcessNeedsYouTitle()}
    >
      <BackgroundProcessRetry />
    </ShellPageState>
  );
}
