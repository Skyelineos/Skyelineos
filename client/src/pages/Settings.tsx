import { AppLayout } from '@/components/layout/AppLayout';
import { PageHeader } from '@/components/common/PageHeader';
import { QboConnectionCard } from '@/components/settings/QboConnectionCard';
import { StripeAchChecklistCard } from '@/components/settings/StripeAchChecklistCard';
import { CalendarConnectionCard } from '@/components/settings/CalendarConnectionCard';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Separator } from '@/components/ui/separator';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Bell,
  Save,
  Upload,
  Image,
  Trash2
} from 'lucide-react';
import { useTheme } from '@/contexts/ThemeContext';
import { ThemeSettings } from '@/components/settings/ThemeSettings';
import { NotificationTriggersSettings } from '@/components/settings/NotificationTriggersSettings';
import { useFcmToken } from '@/hooks/useFcmToken';
import { ProjectDefaultsSettings } from '@/components/settings/ProjectDefaultsSettings';
import { CompanyContactSettings } from '@/components/settings/CompanyContactSettings';
import { BuilderSetupSettings } from '@/components/settings/BuilderSetupSettings';
import DefaultAgreementUpload from '@/components/admin/DefaultAgreementUpload';
import { useBranding } from '@/contexts/BrandingContext';
import { useState } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';

/**
 * Settings (QA wave 2C, Dec 17 2026): fake/dead surfaces removed —
 * hardcoded profile identity with a dead Save, notification switches
 * that persisted nothing, company/business inputs with dead saves,
 * weather locations calling a /api/weather endpoint that does not
 * exist, and a Security tab with fake password/2FA/session controls.
 * What remains is backed by real storage or real integrations.
 */
export default function Settings() {
  const { accentColor } = useTheme();
  const { user } = useAuth();
  const canSetup = user?.role === 'admin' || user?.role === 'gc';
  const { toast } = useToast();
  const { logoUrl, isLoading: brandingLoading, uploadLogo, removeLogo } = useBranding();
  
  // Logo upload state
  const [isUploadingLogo, setIsUploadingLogo] = useState(false);
  
  // User preferences state
  const [preferences, setPreferences] = useState({
    timezone: localStorage.getItem('userTimezone') || 'est',
    dateFormat: localStorage.getItem('userDateFormat') || 'mm-dd-yyyy'
  });
  const [hasUnsavedPreferences, setHasUnsavedPreferences] = useState(false);

  // Preferences handlers
  const handlePreferenceChange = (key: string, value: string) => {
    setPreferences(prev => ({ ...prev, [key]: value }));
    setHasUnsavedPreferences(true);
  };

  const savePreferences = () => {
    try {
      localStorage.setItem('userTimezone', preferences.timezone);
      localStorage.setItem('userDateFormat', preferences.dateFormat);
      setHasUnsavedPreferences(false);
      toast({
        title: "Preferences Saved",
        description: "Your preferences have been updated successfully"
      });
    } catch (error) {
      toast({
        title: "Error",
        description: "Failed to save preferences",
        variant: "destructive"
      });
    }
  };

  const discardPreferences = () => {
    setPreferences({
      timezone: localStorage.getItem('userTimezone') || 'est',
      dateFormat: localStorage.getItem('userDateFormat') || 'mm-dd-yyyy'
    });
    setHasUnsavedPreferences(false);
  };

  // Logo upload handlers
  const handleLogoUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    // Validate file type
    if (!file.type.startsWith('image/')) {
      toast({
        title: "Invalid File Type",
        description: "Please select an image file (PNG, JPG, GIF, etc.)",
        variant: "destructive"
      });
      return;
    }

    // Validate file size (max 5MB)
    if (file.size > 5 * 1024 * 1024) {
      toast({
        title: "File Too Large",
        description: "Logo file must be smaller than 5MB",
        variant: "destructive"
      });
      return;
    }

    try {
      setIsUploadingLogo(true);
      await uploadLogo(file);
      toast({
        title: "Logo Uploaded",
        description: "Company logo has been updated successfully"
      });
    } catch (error: any) {
      toast({
        title: "Upload Failed",
        description: error.message || "Failed to upload logo",
        variant: "destructive"
      });
    } finally {
      setIsUploadingLogo(false);
      // Reset the input
      if (event.target) {
        event.target.value = '';
      }
    }
  };

  const handleLogoRemove = async () => {
    try {
      await removeLogo();
      toast({
        title: "Logo Removed",
        description: "Company logo has been removed successfully"
      });
    } catch (error: any) {
      toast({
        title: "Remove Failed",
        description: error.message || "Failed to remove logo",
        variant: "destructive"
      });
    }
  };

  return (
    <AppLayout>
      <div className="space-y-6">
        {/* Header */}
        <PageHeader
          title="Settings"
          subtitle="Manage your account, preferences, and system configuration"
        />

        {/* Settings Tabs */}
        <Tabs defaultValue={canSetup ? "setup" : "profile"} className="space-y-4">
          <TabsList className="grid w-full grid-cols-4 md:grid-cols-8">
            <TabsTrigger value="setup">Setup</TabsTrigger>
            <TabsTrigger value="profile">Preferences</TabsTrigger>
            <TabsTrigger value="theme">Theme</TabsTrigger>
            <TabsTrigger value="notifications">Notifications</TabsTrigger>
            <TabsTrigger value="triggers">Triggers</TabsTrigger>
            <TabsTrigger value="defaults">Defaults</TabsTrigger>
            <TabsTrigger value="company">Company</TabsTrigger>
            <TabsTrigger value="integrations">Integrations</TabsTrigger>
          </TabsList>

          <TabsContent value="integrations" className="space-y-6">
            <QboConnectionCard />
            {/* Staff-only (admin/gc) inside the card + server-side. */}
            <StripeAchChecklistCard />
            <CalendarConnectionCard />
          </TabsContent>

          <TabsContent value="defaults" className="space-y-6">
            <ProjectDefaultsSettings />
          </TabsContent>

          {/* Preferences — QA wave 2C: the fake Profile Information card
              (hardcoded name/email/phone, dead Save) was removed. */}
          <TabsContent value="profile" className="space-y-6">
            <Card className="bg-gray-50">
              <CardHeader>
                <CardTitle>Preferences</CardTitle>
                <CardDescription>
                  Customize your application experience
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="timezone">Timezone</Label>
                  <Select 
                    value={preferences.timezone} 
                    onValueChange={(value) => handlePreferenceChange('timezone', value)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="est">Eastern Standard Time</SelectItem>
                      <SelectItem value="cst">Central Standard Time</SelectItem>
                      <SelectItem value="mst">Mountain Standard Time</SelectItem>
                      <SelectItem value="pst">Pacific Standard Time</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="dateFormat">Date Format</Label>
                  <Select 
                    value={preferences.dateFormat} 
                    onValueChange={(value) => handlePreferenceChange('dateFormat', value)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="mm-dd-yyyy">MM/DD/YYYY</SelectItem>
                      <SelectItem value="dd-mm-yyyy">DD/MM/YYYY</SelectItem>
                      <SelectItem value="yyyy-mm-dd">YYYY-MM-DD</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5 flex items-center">
                    <div 
                      className="mr-2 h-4 w-4 rounded-full"
                      style={{ backgroundColor: accentColor }}
                    />
                    <div>
                      <Label>Accent Color</Label>
                      <p className="text-sm text-gray-500">
                        Current theme color: {accentColor}
                      </p>
                    </div>
                  </div>
                </div>
                
                <Separator />
                
                {/* Save/Discard Preferences */}
                {hasUnsavedPreferences && (
                  <>
                    <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                      <div className="flex items-center justify-between">
                        <div>
                          <h4 className="font-medium text-blue-900">Unsaved Changes</h4>
                          <p className="text-sm text-theme-primary">
                            You have unsaved preference changes.
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={discardPreferences}
                            className="text-gray-600"
                          >
                            Discard
                          </Button>
                          <Button
                            size="sm"
                            onClick={savePreferences}
                            className="bg-theme-primary hover:bg-theme-primary-hover text-white"
                          >
                            Save Changes
                          </Button>
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* Theme Settings */}
          <TabsContent value="theme" className="space-y-6">
            <ThemeSettings />
          </TabsContent>

          {/* Notification Settings */}
          {/* Notification Settings — QA wave 2C: the old email/project/
              payment/schedule/team switches and frequency picker saved
              nothing (uncontrolled, no persistence) and were removed.
              Push registration below is real; per-trigger channels live
              in the Triggers tab. */}
          <TabsContent value="notifications" className="space-y-6">
            <Card className="bg-gray-50">
              <CardHeader>
                <CardTitle className="flex items-center">
                  <Bell className="mr-2 h-5 w-5" />
                  Notification Preferences
                </CardTitle>
                <CardDescription>
                  Push notifications on this device. What gets sent, and on
                  which channels, is configured in the Triggers tab.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <PushNotificationsCard />
              </CardContent>
            </Card>
          </TabsContent>

          {/* Notification Trigger Engine (configurable channels + templates) */}
          <TabsContent value="triggers" className="space-y-6">
            <NotificationTriggersSettings />
          </TabsContent>

          {/* Company Settings */}
          <TabsContent value="setup" className="space-y-6"><BuilderSetupSettings /></TabsContent>
          <TabsContent value="company" className="space-y-6">
            {/* Company Logo Section */}
            <Card className="bg-gray-50">
              <CardHeader>
                <CardTitle className="flex items-center">
                  <Image className="mr-2 h-5 w-5" />
                  Company Logo
                </CardTitle>
                <CardDescription>
                  Upload and manage your company logo that appears in the navigation and documents
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {brandingLoading ? (
                  <div className="animate-pulse flex items-center space-x-4">
                    <div className="h-20 w-20 bg-gray-300 rounded-lg"></div>
                    <div className="space-y-2">
                      <div className="h-4 w-24 bg-gray-300 rounded"></div>
                      <div className="h-3 w-32 bg-gray-300 rounded"></div>
                    </div>
                  </div>
                ) : (
                  <>
                    {logoUrl ? (
                      <div className="flex items-start space-x-4">
                        <div className="relative">
                          <img
                            src={logoUrl}
                            alt="Company Logo"
                            className="h-20 w-20 object-contain rounded-lg border border-gray-200 bg-white p-2"
                          />
                        </div>
                        <div className="flex-1 space-y-2">
                          <div>
                            <p className="font-medium text-gray-900">Current Logo</p>
                            <p className="text-sm text-gray-500">Logo is displayed in navigation and documents</p>
                          </div>
                          <div className="flex items-center space-x-2">
                            <div>
                              <Input
                                type="file"
                                accept="image/*"
                                onChange={handleLogoUpload}
                                disabled={isUploadingLogo}
                                className="hidden"
                                id="logo-upload"
                              />
                              <Label
                                htmlFor="logo-upload"
                                className="inline-flex items-center px-3 py-2 border border-gray-300 rounded-md text-sm font-medium text-gray-700 bg-white hover:bg-gray-50 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                <Upload className="mr-2 h-4 w-4" />
                                {isUploadingLogo ? 'Uploading...' : 'Replace Logo'}
                              </Label>
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={handleLogoRemove}
                              disabled={isUploadingLogo}
                              className="text-red-600 border-red-300 hover:bg-red-50"
                            >
                              <Trash2 className="mr-2 h-4 w-4" />
                              Remove
                            </Button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="text-center py-6 border-2 border-dashed border-gray-300 rounded-lg">
                        <Image className="mx-auto h-12 w-12 text-gray-400" />
                        <div className="mt-4">
                          <p className="text-sm font-medium text-gray-900">No logo uploaded</p>
                          <p className="text-sm text-gray-500">Upload your company logo to personalize the application</p>
                        </div>
                        <div className="mt-4">
                          <Input
                            type="file"
                            accept="image/*"
                            onChange={handleLogoUpload}
                            disabled={isUploadingLogo}
                            className="hidden"
                            id="logo-upload-empty"
                          />
                          <Label
                            htmlFor="logo-upload-empty"
                            className="inline-flex items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-theme-primary hover:bg-theme-primary-hover cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <Upload className="mr-2 h-4 w-4" />
                            {isUploadingLogo ? 'Uploading...' : 'Upload Logo'}
                          </Label>
                        </div>
                        <p className="mt-2 text-xs text-gray-500">
                          PNG, JPG, GIF up to 5MB
                        </p>
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>

            {/* Company contact shown to subs (settings/companyInfo) */}
            <CompanyContactSettings />

            {/* Default Subcontractor Agreement Management */}
            <DefaultAgreementUpload />
          </TabsContent>

        </Tabs>
      </div>
    </AppLayout>
  );
}
// ─── Push Notifications card ─────────────────────────────────────────────
// Lives inside the Notifications tab. Surfaces the current browser
// permission, the on-device token status, and an Enable button when the
// user hasn't opted in yet. The Settings page is intentionally the place
// to recover from "Maybe Later" without redeploying or hunting for hidden
// flags.

function PushNotificationsCard() {
  const { permission, token, requestPermission } = useFcmToken();

  let permLabel = 'Not set';
  let permColor = 'text-gray-600';
  if (permission === 'granted') { permLabel = 'Granted'; permColor = 'text-green-600'; }
  else if (permission === 'denied') { permLabel = 'Blocked'; permColor = 'text-red-600'; }

  const tokenLabel = token ? 'Active on this device' : (permission === 'granted' ? 'Registering…' : 'Not registered');

  return (
    <div className="rounded-md border border-gray-200 bg-white p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-gray-700" />
            <Label className="text-sm font-semibold">Push Notifications</Label>
          </div>
          <p className="text-sm text-gray-500 mt-1">
            Get instant alerts in your browser for tasks, bids, and project milestones.
          </p>
        </div>
        {permission !== 'granted' ? (
          <Button
            size="sm"
            onClick={requestPermission}
            disabled={permission === 'denied'}
            className="text-white"
            style={{ backgroundColor: '#C9A96E' }}
            title={permission === 'denied' ? 'Re-enable in your browser site settings first' : undefined}
          >
            Enable
          </Button>
        ) : !token ? (
          <Button
            size="sm"
            onClick={requestPermission}
            variant="outline"
          >
            Retry
          </Button>
        ) : null}
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <div>
          <div className="text-gray-500">Permission</div>
          <div className={`mt-0.5 font-medium ${permColor}`}>{permLabel}</div>
        </div>
        <div>
          <div className="text-gray-500">This device</div>
          <div className="mt-0.5 font-medium text-gray-800">{tokenLabel}</div>
        </div>
      </div>
      {permission === 'denied' && (
        <p className="text-xs text-gray-500">
          Notifications are blocked. To re-enable, open your browser site settings for this domain
          and allow notifications, then refresh.
        </p>
      )}
    </div>
  );
}
