/** Shared by the compatibility classifier and PostgreSQL's acceptance guard.
 * Match only a standalone built-in goal, never a compound or qualified request. */
export const COVERAGE_GOAL_PATTERN=String.raw`^\s*资产测试覆盖[度率]\s*(?:达到\s*)?100\s*[%％][。.!！]?\s*$`;
const coverageGoal=new RegExp(COVERAGE_GOAL_PATTERN,'u');
export const isCoverageGoal=(text:string)=>coverageGoal.test(text);
