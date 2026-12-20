import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useLocation } from 'wouter';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/hooks/use-auth';
import { apiRequest } from '@/lib/queryClient';
import { LogIn, AlertCircle } from 'lucide-react';

interface LoginResponse {
  success: boolean;
  user: {
    id: number;
    name: string;
    email: string;
    role: string;
  };
  redirectUrl: string;
}

export default function PortalLogin() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');

  const loginMutation = useMutation({
    mutationFn: async (credentials: { email: string; password: string }) => {
      // Get CSRF token first
      let csrfToken = '';
      try {
        const csrfResponse = await fetch('/api/csrf-token', {
          method: 'GET',
          credentials: 'include',
        });
        if (csrfResponse.ok) {
          const csrfData = await csrfResponse.json();
          csrfToken = csrfData.csrfToken;
        }
      } catch (error) {
        console.warn('Could not get CSRF token, proceeding without it');
      }

      // Use direct fetch for portal login
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      
      if (csrfToken) {
        headers['X-CSRF-Token'] = csrfToken;
      }

      const response = await fetch('/api/portal-login', {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify(credentials),
      });
      
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Login failed' }));
        throw new Error(error.error || 'Login failed');
      }
      
      const portalResponse: LoginResponse & { tokens?: { accessToken: string; refreshToken: string } } = await response.json();
      
      // Store tokens in localStorage for authentication
      if (portalResponse.tokens) {
        localStorage.setItem('accessToken', portalResponse.tokens.accessToken);
        localStorage.setItem('refreshToken', portalResponse.tokens.refreshToken);
        console.warn('Tokens stored in localStorage for development');
      }
      
      return portalResponse;
    },
    onSuccess: (data) => {
      // Manually set the auth state since we bypassed the main auth system
      // This prevents any additional auth calls
      
      toast({
        title: "Login Successful",
        description: `Welcome ${data.user.name}! Redirecting to dashboard...`,
      });
      
      // Force reload to pick up the new authentication cookies
      setTimeout(() => {
        window.location.href = data.redirectUrl || '/dashboard';
      }, 1000);
    },
    onError: (error: any) => {
      setLoginError(error.message || 'Invalid email or password');
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    
    if (!email || !password) {
      setLoginError('Please enter both email and password');
      return;
    }

    loginMutation.mutate({ email, password });
  };


  return (
    <div className="min-h-screen min-h-[100dvh] flex flex-col items-center justify-start sm:justify-center bg-gray-50 py-8 sm:py-12 px-4 sm:px-6 lg:px-8 overflow-y-auto">
      <div className="max-w-md w-full space-y-8">
        <div className="text-center">
          <h2 className="mt-6 text-3xl font-extrabold text-gray-900">
            Skyeline Homes Portal
          </h2>
          <p className="mt-2 text-sm text-gray-600">
            Access your client, subcontractor, or designer portal
          </p>
        </div>

        <Card className="bg-gray-50">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <LogIn className="h-5 w-5" />
              Portal Login
            </CardTitle>
            <CardDescription>
              Enter your portal credentials to access your dashboard
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <Label htmlFor="email">Email Address</Label>
                <Input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Enter your email"
                  className="mt-1"
                  required
                />
              </div>

              <div>
                <Label htmlFor="password">Password</Label>
                <Input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  className="mt-1"
                  required
                />
              </div>

              {loginError && (
                <Alert variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertDescription>{loginError}</AlertDescription>
                </Alert>
              )}

              <Button
                type="submit"
                disabled={loginMutation.isPending}
                className="w-full"
              >
                {loginMutation.isPending ? 'Logging in...' : 'Sign In'}
              </Button>
            </form>

          </CardContent>
        </Card>
      </div>
    </div>
  );
}