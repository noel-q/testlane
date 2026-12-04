import { z } from 'zod'
import { listCases, createCase } from '@testlane/db/services/test-case'
import { resolveSessionActor } from '@/lib/api/session'
import { handleRouteError } from '@/lib/api/errors'
import { listCasesQuerySchema, createCaseBodySchema, filterGroupSetSchema, parseExternalRefQuery } from '@/lib/api/schemas'
import { jsonCreated, jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

/** WI-190: the page size an API token gets from the case list when it sends no `limit`. */
const TOKEN_DEFAULT_CASE_LIMIT = 100

type RouteContext = {
  params: Promise<{ projectId: string }>
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const { searchParams } = new URL(request.url)
    const query = listCasesQuerySchema.parse({
      folderId: searchParams.get('folderId') ?? undefined,
      includeArchived: searchParams.get('includeArchived') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
      offset: searchParams.get('offset') ?? undefined,
      conditions: searchParams.get('conditions') ?? undefined,
      keyword: searchParams.get('keyword') ?? undefined,
      statusChip: searchParams.get('statusChip') ?? undefined,
      missingRequiredFields: searchParams.get('missingRequiredFields') ?? undefined,
      linkedToRequirement: searchParams.get('linkedToRequirement') ?? undefined,
      notLinkedToRequirement: searchParams.get('notLinkedToRequirement') ?? undefined,
      sortBy: searchParams.get('sortBy') ?? undefined,
      sortDir: searchParams.get('sortDir') ?? undefined,
    })
    // WI-90: with the pair, every other filter is ignored (listCases).
    const externalRef = parseExternalRefQuery(searchParams)

    const filter = query.conditions
      ? z
          .string()
          .transform((raw, ctx) => {
            try {
              return JSON.parse(raw) as unknown
            } catch {
              ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'conditions must be valid JSON' })
              return z.NEVER
            }
          })
          .pipe(filterGroupSetSchema)
          .parse(query.conditions)
      : undefined

    // WI-190 (Riley, 2026-11-12): an API token that sends no `limit` gets 100 cases a page; a browser session keeps
    // the whole list, which the app's Test Cases load relies on. The external-id lookup is never paged.
    const limit = query.limit ?? (actor.auth === 'token' && !externalRef ? TOKEN_DEFAULT_CASE_LIMIT : undefined)

    const { cases, hasMore, next, total } = await listCases({
      actorId: actor.id,
      projectId,
      folderId: query.folderId,
      includeArchived: query.includeArchived,
      limit,
      offset: query.offset,
      filter,
      keyword: query.keyword,
      statusChip: query.statusChip,
      missingRequiredFields: query.missingRequiredFields,
      linkedToRequirement: query.linkedToRequirement,
      notLinkedToRequirement: query.notLinkedToRequirement,
      sortBy: query.sortBy,
      sortDir: query.sortDir,
      externalRef,
    })

    return jsonSuccess({ cases, hasMore, next, total })
  } catch (err) {
    return handleRouteError(err)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const body = createCaseBodySchema.parse(await request.json())

    const created = await createCase({
      actorId: actor.id,
      projectId,
      folderId: body.folderId,
      title: body.title,
      priority: body.priority,
      type: body.type,
      preconditions: body.preconditions,
      description: body.description,
      tags: body.tags,
      assignedTo: body.assignedTo,
      steps: body.steps,
      template: body.template,
      stepsText: body.stepsText,
      expectedResultText: body.expectedResultText,
      customFieldValues: body.customFieldValues,
      creationSource: body.creationSource,
      externalSource: body.externalSource,
      externalId: body.externalId,
      createdAt: body.createdAt,
      createdBy: body.createdBy,
      updatedAt: body.updatedAt,
      importCaseRef: body.caseRef,
    })

    return jsonCreated(created)
  } catch (err) {
    return handleRouteError(err)
  }
}
