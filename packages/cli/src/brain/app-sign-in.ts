import { agentSignInUrl } from '@inkeep/openknowledge-core/constants/product';
import { linkHandler } from '../utils/link-handler.ts';
import { launchUrl } from '../utils/open-browser.ts';
import { brainCliProduct } from './running-product.ts';

export async function openCloudAppSignIn(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (process.env.OK_LOCAL_DEV_PROFILE !== undefined) return false;
  const { protocolScheme } = brainCliProduct();
  if (process.platform !== 'darwin' && !(await linkHandler(protocolScheme, env, 5_000)))
    return false;
  return new Promise((resolve) => {
    launchUrl(agentSignInUrl(protocolScheme), { background: true, env }, (err) =>
      resolve(err === null),
    );
  });
}
