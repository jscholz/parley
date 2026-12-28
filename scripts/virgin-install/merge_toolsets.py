import sys, re
p = sys.argv[1]; txt = open(p).read()
# platform_toolsets.parley must stay UNSET: hermes' default for a plugin platform (the hermes-parley
# composite = core tools + plugin toolsets) is what gives chats their tools. The old block
# [hermes-parley, parley] made hermes read the row as explicit and dropped every core tool.
m = re.search(r'^platform_toolsets:\n(?:[ \t]+.*\n)*?[ \t]+parley:', txt, re.M)
print("platform_toolsets.parley present: %s (should be False; remove it if True)" % bool(m))
