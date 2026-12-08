import FactorMiningPanel from "../../../src/components/optimize/FactorMiningPanel";
import OptimizeNav from "../../../src/components/optimize/OptimizeNav";

export default function FactorMiningPage() {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <OptimizeNav />
      <div style={{ flex: 1, overflow: 'auto' }}>
        <FactorMiningPanel />
      </div>
    </div>
  );
}
