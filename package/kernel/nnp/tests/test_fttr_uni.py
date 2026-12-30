"""Check the FTTR fallback and destination validation in the NNP L2 compiler."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path, help='path to package/kernel/nnp/src')
src = parser.parse_args().source.resolve()

harness = r'''
#include <assert.h>
#include <stdio.h>
#include "nnp_flow_table.h"
#include "nnp_base_hw_abi.h"

int main(void) {
    struct nnp_ft_l2_action_acc a = {.rewrite_mac = 1};
    struct nnp_ft_nh_spec nh;
    bool need = false;
    const uint8_t uni = NNP_NNP_FTTR_UNI_PORT;
    assert(uni == 56);
    assert(nnp_ft_compile_l2_encap_actions(&a, uni, &nh, &need) == -EOPNOTSUPP);
    assert(nnp_ft_compile_l2_encap_actions(NULL, uni, &nh, &need) == -EINVAL);
    assert(nnp_ft_compile_l2_encap_actions(&a, uni, NULL, &need) == -EINVAL);
    assert(nnp_ft_compile_l2_encap_actions(&a, uni, &nh, NULL) == -EINVAL);
    for (unsigned p = 0; p <= 255; p++) {
        if (p == uni) continue;
        bool valid = p <= 6 || (p >= 49 && p <= 51);
        int rc = nnp_ft_compile_l2_encap_actions(&a, p, &nh, &need);
        assert(rc == (valid ? 0 : -EINVAL));
        if (valid) assert(nh.dst_hw_port == p && need);
    }
    puts("PASS FTTR UNI 56: unsupported, 255 other ports unchanged and NULL inputs rejected");
}
'''

with tempfile.TemporaryDirectory() as temp:
    path = Path(temp)
    (path / 'test.c').write_text(harness, encoding='utf8')
    subprocess.run([os.getenv('CC', 'cc'), '-std=gnu11', '-O2', '-Wall', '-Wextra',
                    '-Werror', '-ffunction-sections', '-Wl,--gc-sections', '-I', str(src),
                    'test.c', str(src / 'nnp_flow_table.c'), '-o', 'test'], cwd=path, check=True)
    subprocess.run([str(path / 'test')], cwd=path, check=True)
