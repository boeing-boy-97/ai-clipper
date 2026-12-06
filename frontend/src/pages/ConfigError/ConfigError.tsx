import { LogoMark } from "../../components/brand/Logo";
import "./ConfigError.css";

/**
 * Shown when a production build has no backend configured.
 *
 * The alternative — what the app used to do — is to run a local simulation that invents clips and
 * reports fake completions. A user cannot tell the difference, so they trust output that does not
 * exist. Naming the actual missing variables is more useful than a blank screen and more honest
 * than a fake product.
 */
export default function ConfigError() {
  return (
    <div className="config-error">
      <div className="config-error__card">
        <div className="config-error__mark">
          <LogoMark size={44} />
        </div>
        <h1 className="config-error__title">ClipForge is not configured</h1>
        <p className="config-error__body">
          This deployment was built without its backend settings, so there is nothing to connect to.
          Nothing was processed and no data was lost.
        </p>
        <div className="config-error__fix">
          <p className="config-error__fix-title">Set these at build time, then redeploy:</p>
          <ul>
            <li><code>VITE_SUPABASE_URL</code></li>
            <li><code>VITE_SUPABASE_ANON_KEY</code></li>
            <li><code>VITE_API_BASE_URL</code> (if the API is on a different host)</li>
          </ul>
          <p className="config-error__note">
            Deploying a public demo on purpose? Set <code>VITE_ALLOW_DEMO=true</code> instead. Demo
            mode is a local simulation and is always labelled as such in the interface.
          </p>
        </div>
      </div>
    </div>
  );
}
