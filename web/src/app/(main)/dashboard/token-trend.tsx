"use client";
import {memo} from 'react';
import {Bar,BarChart,CartesianGrid,XAxis,YAxis} from 'recharts';
import {ChartContainer,ChartTooltip,ChartTooltipContent,type ChartConfig} from '@/components/ui/chart';
import {formatTokenCount} from '@/lib/token-usage';
import {dailyTrendConfig} from './token-chart-config';
export default memo(function TokenTrend({data}:{data:Array<{date:string;input:number;cacheRead:number;output:number;incomplete:boolean}>}){
 return (
              <ChartContainer config={dailyTrendConfig} className="h-[200px] w-full">
                <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} maxBarSize={40}>
                  <CartesianGrid vertical={false} />
                  <XAxis
                    dataKey="date"
                    tickLine={false}
                    axisLine={false}
                    tick={{ fontSize: 10 }}
                    tickMargin={6}
                    interval="preserveStartEnd"
                  />
                  <YAxis
                    tickFormatter={(v) => formatTokenCount(Number(v))}
                    tickLine={false}
                    axisLine={false}
                    tick={{ fontSize: 10 }}
                    width={44}
                  />
                  <ChartTooltip
                    cursor={false}
                    content={
                      <ChartTooltipContent
                        indicator="line"
                        labelFormatter={(date, payload) => (
                          <>{date}{payload[0]?.payload?.incomplete ? " · 已记录用量" : ""}</>
                        )}
                        formatter={(value, name) => (
                          <div className="flex w-full items-center justify-between gap-4">
                            <span>
                              {(dailyTrendConfig as Record<string, { label: string }>)[String(name)]?.label ??
                                String(name)}
                            </span>
                            <span className="font-mono font-semibold tabular-nums">{formatTokenCount(Number(value))}</span>
                          </div>
                        )}
                      />
                    }
                  />
                  {Object.keys(dailyTrendConfig).map((key) => (
                    <Bar key={key} dataKey={key} isAnimationActive={false} fill={`var(--color-${key})`} radius={[4, 4, 0, 0]} />
                  ))}
                </BarChart>
              </ChartContainer>);
});
