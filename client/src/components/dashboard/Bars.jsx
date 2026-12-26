import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

const COLORS = ['#34d399', '#60a5fa'];
/** A bar chart. The same numbers are always shown in a table or list next to it. */
export default function Bars({ data, x, series, label }) {
  return (
    <div role="img" aria-label={label} style={{ height: 260 }}>
      <ResponsiveContainer>
        <BarChart data={data}>
          <CartesianGrid stroke="#2b3a5a" vertical={false} />
          <XAxis dataKey={x} stroke="#9aa6bf" />
          <YAxis stroke="#9aa6bf" allowDecimals={false} />
          <Tooltip contentStyle={{ background: '#182033', border: '1px solid #3a4763' }} cursor={{ fill: '#22304d' }} />
          {series.length > 1 && <Legend />}
          {series.map(([key, name], i) => <Bar key={key} dataKey={key} name={name} fill={COLORS[i]} radius={[4, 4, 0, 0]} />)}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
