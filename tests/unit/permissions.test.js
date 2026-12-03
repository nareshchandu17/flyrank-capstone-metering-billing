const { ROLES, PERMISSIONS, hasPermission, ROLE_PERMISSIONS } = require('../../src/config/permissions');

describe('Unit Tests: RBAC Permissions Matrix', () => {
  test('1. Platform Admin has all platform and tenant permissions', () => {
    expect(hasPermission(ROLES.PLATFORM_ADMIN, PERMISSIONS.PLATFORM_MANAGE)).toBe(true);
    expect(hasPermission(ROLES.PLATFORM_ADMIN, PERMISSIONS.TENANTS_CREATE)).toBe(true);
    expect(hasPermission(ROLES.PLATFORM_ADMIN, PERMISSIONS.BILLING_MANAGE)).toBe(true);
    expect(hasPermission(ROLES.PLATFORM_ADMIN, PERMISSIONS.API_KEYS_MANAGE)).toBe(true);
  });

  test('2. Tenant Owner has tenant management and billing permissions, but not platform admin', () => {
    expect(hasPermission(ROLES.TENANT_OWNER, PERMISSIONS.TENANT_UPDATE)).toBe(true);
    expect(hasPermission(ROLES.TENANT_OWNER, PERMISSIONS.MEMBERS_MANAGE)).toBe(true);
    expect(hasPermission(ROLES.TENANT_OWNER, PERMISSIONS.BILLING_MANAGE)).toBe(true);
    expect(hasPermission(ROLES.TENANT_OWNER, PERMISSIONS.API_KEYS_MANAGE)).toBe(true);
    expect(hasPermission(ROLES.TENANT_OWNER, PERMISSIONS.PLATFORM_MANAGE)).toBe(false);
    expect(hasPermission(ROLES.TENANT_OWNER, PERMISSIONS.TENANTS_CREATE)).toBe(false);
  });

  test('3. Billing Manager can view and manage billing, but cannot manage API keys or platform', () => {
    expect(hasPermission(ROLES.BILLING_MANAGER, PERMISSIONS.BILLING_VIEW)).toBe(true);
    expect(hasPermission(ROLES.BILLING_MANAGER, PERMISSIONS.BILLING_MANAGE)).toBe(true);
    expect(hasPermission(ROLES.BILLING_MANAGER, PERMISSIONS.INVOICES_VIEW)).toBe(true);
    expect(hasPermission(ROLES.BILLING_MANAGER, PERMISSIONS.API_KEYS_MANAGE)).toBe(false);
    expect(hasPermission(ROLES.BILLING_MANAGER, PERMISSIONS.MEMBERS_MANAGE)).toBe(false);
    expect(hasPermission(ROLES.BILLING_MANAGER, PERMISSIONS.PLATFORM_MANAGE)).toBe(false);
  });

  test('4. Developer can manage API keys and view usage, but cannot manage billing or members', () => {
    expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.API_KEYS_MANAGE)).toBe(true);
    expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.API_KEYS_VIEW)).toBe(true);
    expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.USAGE_VIEW)).toBe(true);
    expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.BILLING_MANAGE)).toBe(false);
    expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.BILLING_VIEW)).toBe(false);
    expect(hasPermission(ROLES.DEVELOPER, PERMISSIONS.MEMBERS_MANAGE)).toBe(false);
  });

  test('5. Viewer has strictly read-only access to usage, invoices, and tenant', () => {
    expect(hasPermission(ROLES.VIEWER, PERMISSIONS.USAGE_VIEW)).toBe(true);
    expect(hasPermission(ROLES.VIEWER, PERMISSIONS.INVOICES_VIEW)).toBe(true);
    expect(hasPermission(ROLES.VIEWER, PERMISSIONS.BILLING_VIEW)).toBe(true);
    expect(hasPermission(ROLES.VIEWER, PERMISSIONS.API_KEYS_MANAGE)).toBe(false);
    expect(hasPermission(ROLES.VIEWER, PERMISSIONS.BILLING_MANAGE)).toBe(false);
    expect(hasPermission(ROLES.VIEWER, PERMISSIONS.TENANT_UPDATE)).toBe(false);
  });

  test('6. Null, undefined, or unknown roles return false', () => {
    expect(hasPermission(null, PERMISSIONS.USAGE_VIEW)).toBe(false);
    expect(hasPermission(undefined, PERMISSIONS.USAGE_VIEW)).toBe(false);
    expect(hasPermission('Unknown Role', PERMISSIONS.USAGE_VIEW)).toBe(false);
    expect(hasPermission(ROLES.DEVELOPER, null)).toBe(false);
  });
});
