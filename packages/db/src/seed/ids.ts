/** Stable ULIDs for local dev seed — safe to reference in tests and docs. */

export const SEED_ORG_SLUG = 'testlane-dev'

export const ids = {
  org: '01SEED00000000000000000001',

  users: {
    noel: '01SEED00000000000000000002',
    riley: '01SEED00000000000000000003',
    elena: '01SEED00000000000000000004',
    devon: '01SEED00000000000000000005',
    owen: '01SEED00000000000000000006',
    sam: '01SEED00000000000000000007',
    hana: '01SEED00000000000000000008',
    tom: '01SEED00000000000000000009',
    grace: '01SEED00000000000000000020',
    /** Break-glass Testlane Admin — password from DEMO_USER_PASSWORD, not SEED_EMAILS. */
    demoAdmin: '01SEED00000000000000000021',
    isaac: '01SEED00000000000000000022',
  },

  projects: {
    web: '01SEED00000000000000000010',
    mobile: '01SEED00000000000000000011',
    viewer: '01SEED00000000000000000012',
    portal: '01SEED00000000000000000013',
    reporting: '01SEED00000000000000000014',
    apiGateway: '01SEED00000000000000000015',
    /** 7th project — richly-seeded explorable demo (folders/cases/plans/runs at
     * every lifecycle stage). See demo-project-seed.ts. Default landing project
     * for the fresh app and the "Create Demo Project" clone-source. */
    demo: '01SEED00000000000000000016',
    payments: '01SEED00000000000000000017',
    billing: '01SEED00000000000000000018',
  },

  folders: {
    webStudySetup: '01SEED00000000000000000100',
    webVisits: '01SEED00000000000000000101',
    mobileUpload: '01SEED00000000000000000110',
    mobileQc: '01SEED00000000000000000111',
    viewerLoad: '01SEED00000000000000000120',
    viewerAnnotations: '01SEED00000000000000000121',
    ssoLogin: '01SEED00000000000000000130',
    ssoRoles: '01SEED00000000000000000131',
    reportingExport: '01SEED00000000000000000140',
    reportingScheduled: '01SEED00000000000000000141',
    apiRouting: '01SEED00000000000000000150',
    apiAuth: '01SEED00000000000000000151',
  },

  cases: {
    webTc1001: '01SEED00000000000000000200',
    webTc1002: '01SEED00000000000000000201',
    webTc1003: '01SEED00000000000000000202',
    webTc1004: '01SEED00000000000000000203',
    mobileTc1001: '01SEED00000000000000000210',
    mobileTc1002: '01SEED00000000000000000211',
    viewerTc1001: '01SEED00000000000000000220',
    ssoTc1001: '01SEED00000000000000000230',
    ssoTc1002: '01SEED00000000000000000231',
    reportingTc1001: '01SEED00000000000000000240',
    apiTc1001: '01SEED00000000000000000250',
  },

  steps: {
    webTc1001S1: '01SEED00000000000000000300',
    webTc1001S2: '01SEED00000000000000000301',
    webTc1002S1: '01SEED00000000000000000302',
    webTc1002S2: '01SEED00000000000000000303',
    webTc1003S1: '01SEED00000000000000000304',
    webTc1004S1: '01SEED00000000000000000305',
    mobileTc1001S1: '01SEED00000000000000000310',
    mobileTc1002S1: '01SEED00000000000000000311',
    viewerTc1001S1: '01SEED00000000000000000320',
    ssoTc1001S1: '01SEED00000000000000000330',
    ssoTc1002S1: '01SEED00000000000000000331',
    reportingTc1001S1: '01SEED00000000000000000340',
    apiTc1001S1: '01SEED00000000000000000350',
  },

  plans: {
    webRegression: '01SEED00000000000000000400',
    mobileSmoke: '01SEED00000000000000000401',
    /** Demo Project plans — stable so validate scripts can target them. */
    demoCriticalPath: '01SEED00000000000000000410',
    demoFullRegression: '01SEED00000000000000000411',
  },

  planCases: {
    webPc1: '01SEED00000000000000000500',
    webPc2: '01SEED00000000000000000501',
    webPc3: '01SEED00000000000000000502',
    webPc4: '01SEED00000000000000000503',
    mobilePc1: '01SEED00000000000000000510',
    mobilePc2: '01SEED00000000000000000511',
  },

  projectRoles: {
    rileyWeb: '01SEED00000000000000000600',
    elenaWeb: '01SEED00000000000000000601',
    owenMobile: '01SEED00000000000000000602',
  },

  /** Admin-panel built-in role definitions (Phase G). Matched to the frontend
   * by NAME on sync, so these ids are internal-only; names must stay aligned
   * with rbac.ts's ADMIN_USER_ROLES. */
  roleDefinitions: {
    owner: '01SEED00000000000000000700',
    administrator: '01SEED00000000000000000701',
    projectAdmin: '01SEED00000000000000000702',
    editor: '01SEED00000000000000000703',
    runManager: '01SEED00000000000000000704',
    runExecutor: '01SEED00000000000000000705',
    viewer: '01SEED00000000000000000706',
  },
} as const

/** Primary IDs for TestRunService.create() manual testing */
export const seedRefs = {
  // Default-roster change: only the Demo Project carries seeded plans/cases
  // now, so validation scripts target it instead of Web App.
  projectId: ids.projects.demo,
  testPlanId: ids.plans.demoCriticalPath,
  createdBy: ids.users.riley,
} as const
