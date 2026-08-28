import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { ollama } from '@/lib/ollama'
import { checkAndConsumeQuota } from '@/lib/quotas'
import { enforceRateLimit, rateKeyFromRequest } from '@/lib/rateLimit'
import { supabaseAdmin } from '@/lib/supabase'
import {
  aggregateSummaryData,
  buildSummaryPrompt, isLocale, isSummaryResponse, parseModelJson, parsePeriod, SUMMARY_MODEL,
  SUMMARY_MONTHLY_QUOTA, SUMMARY_RATE_LIMIT, SUMMARY_RATE_WINDOW_SECONDS, SummaryDevLog,
} from '@/lib/summary'
import type { Goal } from '@/types/goals'
import {LOCALES} from "@/lib/locales";

export async function POST(request: NextRequest) {
  try {
    // 1. Authenticate user
    const session = getSessionFromRequest(request)
    if (!session) {
      return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 })
    }

    // 2. Validate request body
    const body = await request.json()
    const period = parsePeriod(body?.period)
    if (!period) {
      return NextResponse.json(
        { success: false, error: 'period must include a type (week, month, or custom) and valid startDate/endDate (YYYY-MM-DD)' },
        { status: 400 }
      )
    }

    if (!isLocale(body?.language)) {
      return NextResponse.json(
          { success: false, error: `Language must be one of ${LOCALES.join(", ")}`},
          { status: 400 }
      )
    }


    // 3. Rate limit
    const rateLimit = await enforceRateLimit({
      key: `${rateKeyFromRequest(request, session.userId)}:summary`,
      limit: SUMMARY_RATE_LIMIT,
      windowSec: SUMMARY_RATE_WINDOW_SECONDS,
    })
    if (!rateLimit.ok) {
      return NextResponse.json(
        { success: false, error: 'Rate limit exceeded. Try again later.' },
        { status: 429, headers: { 'Retry-After': String(rateLimit.retryAfterSec || SUMMARY_RATE_WINDOW_SECONDS) } }
      )
    }

    // 4. Query database
    const [{ data: goals, error: goalsError }, { data: devLogs, error: devLogsError }] = await Promise.all([
      supabaseAdmin()
        .from('goals')
        .select('*')
        .eq('user_id', session.userId)
        .in('status', ['active', 'completed'])
        .lte('start_date', period.endDate)
        .gte('end_date', period.startDate),
      supabaseAdmin()
        .from('dev_logs')
        .select('date, mood, learnings, tasks')
        .eq('user_id', session.userId)
        .gte('date', period.startDate)
        .lte('date', period.endDate)
        .order('date', { ascending: true }),
    ])
    if (goalsError) throw goalsError
    if (devLogsError) throw devLogsError
    if (!goals?.length) {
      return NextResponse.json(
        { success: false, error: 'No active or completed goals overlap the requested period.' },
        { status: 422 }
      )
    }

    // 5. Check quota usage
    const quota = await checkAndConsumeQuota({
      userId: session.userId,
      action: 'summary_generate',
      period: 'month',
      limit: SUMMARY_MONTHLY_QUOTA,
    })
    if (!quota.ok) {
      return NextResponse.json(
        { success: false, error: `Monthly summary quota reached (${quota.limit}).` },
        { status: 403 }
      )
    }

    // 6. Aggregate the data, build the prompt, ask the LLM.
    const summaryData = aggregateSummaryData(period, goals as Goal[], devLogs as SummaryDevLog[])
    const { prompt, schema } = buildSummaryPrompt(summaryData, body.language);
    const modelResponse = await ollama.generate({
      model: SUMMARY_MODEL,
      prompt,
      format: schema,
      stream: false,
      options: { temperature: 0.2 },
    })

    // 7. Process model output
    let result: unknown
    try {
      result = parseModelJson(modelResponse.response)
    } catch {
      return NextResponse.json({ success: false, error: 'The summary provider returned invalid JSON.' }, { status: 502 })
    }
    if (!isSummaryResponse(result, new Set(summaryData.goals.map(({ goal }) => goal.id)))) {
      return NextResponse.json({ success: false, error: 'The summary provider returned an invalid summary structure.' }, { status: 502 })
    }

    return NextResponse.json({
      success: true,
      data: {
        period,
        goalAssessments: result.goalAssessments,
        goals: summaryData.goals.map(({ goal }) => ({ id: goal.id, name: goal.name })),
      },
    })
  } catch (error) {
    console.error('Generate summary error:', error)
    return NextResponse.json({ success: false, error: 'Failed to generate summary.' }, { status: 500 })
  }
}
