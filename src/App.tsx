import { useEffect } from 'react';
import { Redirect, Switch, Route, useLocation } from 'wouter';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { UnifiedDashboard } from '@/pages/UnifiedDashboard';
import { Settings } from '@/pages/Settings';
import { Setup } from '@/pages/Setup';
import { FAQ } from '@/pages/FAQ';
import { LoginGate } from '@/components/auth/LoginGate';
import { BrandSplash } from '@/components/auth/BrandSplash';
import { useSetupStatus } from '@/hooks/useSetupStatus';

export { isRouteAuthorized } from '@/lib/routeAuth';
export type { Principal } from '@/lib/routeAuth';

function Router() {
  const [location, navigate] = useLocation();
  const { isLoading, capabilities, needsSetup } = useSetupStatus();

  useEffect(() => {
    if (!isLoading && needsSetup && location !== '/setup') {
      navigate('/setup');
    }
  }, [isLoading, needsSetup, location, navigate]);

  if (isLoading) {
    return <BrandSplash message="Checking configuration..." />;
  }

  return (
    <Switch>
      <Route path="/">
        <UnifiedDashboard />
      </Route>
      <Route path="/setup">
        {capabilities.setup ? <Setup /> : <Redirect to="/" />}
      </Route>
      <Route path="/settings">
        <Settings />
      </Route>
      <Route>
        <UnifiedDashboard />
      </Route>
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Switch>
        {/* Public, non-sensitive route rendered outside the auth gate. */}
        <Route path="/faq">
          <FAQ />
        </Route>
        <Route>
          <LoginGate>
            <Router />
          </LoginGate>
        </Route>
      </Switch>
    </QueryClientProvider>
  );
}

export default App;
