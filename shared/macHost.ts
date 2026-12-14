// Wire types between devd and the Mac listener for local-Mac sessions.
export interface MacProject { name: string; path: string; origin: string | null }
export interface MacProjectsList { roots: string[]; projects: MacProject[]; skipped: { path: string; reason: string }[] }
export interface MacListenerError { error: string; code: string; files?: string[] }
