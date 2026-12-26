import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

const COLORS = ['#34d399', '#60a5fa'];
const axis = { stroke: '#9aa6bf', tick: { fontSize: 13 } };
const tooltip = { contentStyle: { background: '#182033', border: '1px solid #3a4763' } };
const grid = <CartesianGrid stroke="#2b3a5a" vertical={false} />;
/** Charts are pictures of numbers that always also appear in a table, so the label only says what is drawn. */
const Frame = ({ label, height = 260, children }) => <div role="img" aria-label={label} style={{ height }}><ResponsiveContainer>{children}</ResponsiveContainer></div>;

/** series: [[key, name], ...], at most two. */
export function Bars({ data, x, series, label }) {
  return (
    <Frame label={label}>
      <BarChart data={data}>
        {grid}<XAxis dataKey={x} {...axis} /><YAxis {...axis} allowDecimals={false} width={44} /><Tooltip {...tooltip} cursor={{ fill: '#22304d' }} />
        {series.length > 1 && <Legend />}
        {series.map(([key, name], i) => <Bar isAnimationActive={false} key={key} dataKey={key} name={name} fill={COLORS[i]} radius={[4, 4, 0, 0]} />)}
      </BarChart>
    </Frame>
  );
}

/** Lines over the same x values. The second line is dashed, so the two differ without relying on colour. */
export function Lines({ data, x, series, label, xLabel }) {
  return (
    <Frame label={label}>
      <LineChart data={data} margin={{ bottom: 12 }}>
        {grid}<XAxis dataKey={x} {...axis} label={{ value: xLabel, position: 'insideBottom', offset: -8, fill: '#9aa6bf' }} /><YAxis {...axis} width={44} /><Tooltip {...tooltip} /><Legend verticalAlign="top" />
        {series.map(([key, name], i) => <Line isAnimationActive={false} key={key} dataKey={key} name={name} stroke={COLORS[i]} strokeWidth={2.5} strokeDasharray={i ? '6 4' : undefined} dot={{ r: 3 }} connectNulls />)}
      </LineChart>
    </Frame>
  );
}

/** Ranked values, longest first, with room for names. */
export function Ranking({ data, name, value, label }) {
  return (
    <Frame label={label} height={Math.max(120, data.length * 38 + 40)}>
      <BarChart data={data} layout="vertical" margin={{ left: 8, right: 24 }}>
        <XAxis type="number" {...axis} /><YAxis type="category" dataKey={name} {...axis} width={130} /><Tooltip {...tooltip} cursor={{ fill: '#22304d' }} />
        <Bar isAnimationActive={false} dataKey={value} fill={COLORS[0]} radius={[0, 4, 4, 0]} label={{ position: 'right', fill: '#e8ecf4' }} />
      </BarChart>
    </Frame>
  );
}
