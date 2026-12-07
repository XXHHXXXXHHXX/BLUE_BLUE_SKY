import BayesOptimizePanel from "../../../src/components/optimize/BayesOptimizePanel";
import OptimizeNav from "../../../src/components/optimize/OptimizeNav";

export default function BayesianOptimizePage() {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <OptimizeNav />
      <div style={{ flex: 1, overflow: 'auto' }}>
        <BayesOptimizePanel />
      </div>
    </div>
  );
}
